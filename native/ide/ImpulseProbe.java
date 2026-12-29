// SPDX-License-Identifier: Apache-2.0
// Source-file launcher for JDK 17+. Uses JDI directly and needs no IDE plug-in.
// stdout is reserved for the event protocol. The debuggee never writes to it.
import com.sun.jdi.*;
import com.sun.jdi.connect.*;
import com.sun.jdi.event.*;
import com.sun.jdi.request.*;
import java.io.*;
import java.nio.charset.StandardCharsets;
import java.nio.file.Path;
import java.util.*;
import java.util.concurrent.*;
import java.util.regex.*;

public final class ImpulseProbe {
    private static final String[] SKIP = {"java.*", "javax.*", "jdk.*", "sun.*", "com.sun.*", "kotlin.*", "kotlinx.*"};
    private static final Pattern CONDITION = Pattern.compile(
        "([\\w$]+)(?:\\.([\\w$]+))?\\s*(?:(==|!=|>=|<=|>|<)\\s*(.*))?");
    private record Point(String path, int line, String condition) {}
    private final List<Point> points = new ArrayList<>();
    private final BlockingQueue<String> messages = new LinkedBlockingQueue<>(256);
    private final BufferedReader input = new BufferedReader(new InputStreamReader(System.in, StandardCharsets.UTF_8));
    private final Set<String> installed = new HashSet<>();
    private volatile Process child;
    private VirtualMachine vm;
    private EventRequestManager requests;
    private ThreadReference current;
    private EventSet pending;
    private boolean atEntry;
    private boolean stop;
    private String entry;

    private static String quote(String s) {
        StringBuilder b = new StringBuilder("\"");
        for (int i=0; i<s.length(); ++i) {
            char c=s.charAt(i);
            switch (c) {
                case '\\', '"' -> b.append('\\').append(c);
                case '\t' -> b.append("\\t");
                case '\r' -> b.append("\\r");
                case '\n' -> b.append("\\n");
                default -> {
                    if (c < 32 || Character.isSurrogate(c)) b.append(String.format("\\u%04x",(int)c));
                    else b.append(c);
                }
            }
        }
        return b.append('"').toString();
    }
    private static synchronized void send(String body) {
        System.out.println("{"+body+"}");
        System.out.flush();
    }
    private static void output(String text) {
        send("\"event\":\"output\",\"text\":"+quote(text));
    }
    private static Thread background(Runnable job) {
        Thread t = new Thread(job);
        t.setDaemon(true); t.start();
        return t;
    }
    private static Thread pump(InputStream stream) {
        return background(() -> {
            try (Reader r = new InputStreamReader(stream, StandardCharsets.UTF_8)) {
                char[] text = new char[4096];
                for (int n; (n=r.read(text))!=-1;) output(new String(text,0,n));
            } catch (IOException ignored) {}
        });
    }
    private static String decode(String s) {
        return new String(Base64.getDecoder().decode(s), StandardCharsets.UTF_8);
    }
    private void updatePoints(String msg) {
        points.clear();
        installed.clear();
        String[] parts = msg.split("\t",-1);
        for (int i=1; i+2<parts.length && i<3000; i+=3)
            points.add(new Point(decode(parts[i]),Integer.parseInt(parts[i+1]),decode(parts[i+2])));
        if (requests!=null) {
            requests.deleteAllBreakpoints();
            atEntry=false;
            for (ReferenceType type:vm.allClasses())
                if (type.isPrepared() && !type.isAbstract() && !type.name().startsWith("java.")) install(type);
        }
    }
    private static String path(Location l) {
        try { return l.sourcePath(); }
        catch (AbsentInformationException x) { return ""; }
    }
    private static boolean matches(String requested, String source) {
        return requested.equals(source) || requested.endsWith("/"+source);
    }
    private void breakpoint(Location l, String expression) {
        if (!installed.add(l.declaringType().name()+"#"+l.method().name()+l.method().signature()+"@"+l.codeIndex())) return;
        BreakpointRequest b=requests.createBreakpointRequest(l);
        b.putProperty("condition",expression);
        b.setSuspendPolicy(EventRequest.SUSPEND_ALL); b.enable();
    }
    private void install(ReferenceType type) {
        try {
            if (atEntry && type.name().equals(entry)) {
                for (Method m:type.methodsByName("main")) if (m.isStatic() && !m.isSynthetic()) {
                    List<Location> lines=m.allLineLocations();
                    if (!lines.isEmpty()) { breakpoint(lines.get(0),""); atEntry=false; break; }
                }
            }
            if (points.isEmpty()) return;
            List<String> paths=type.sourcePaths(null);
            for (Point p:points) {
                boolean exact=paths.stream().anyMatch(s -> matches(p.path,s));
                if (!exact && paths.stream().noneMatch(s -> matches(p.path,Path.of(s).getFileName().toString()))) continue;
                for (Location l:type.locationsOfLine(p.line)) {
                    // Kotlin may map inlined code to another source file.
                    if (matches(p.path,path(l)) || !exact && matches(p.path,l.sourceName())) breakpoint(l,p.condition);
                }
            }
        } catch (AbsentInformationException | ClassNotPreparedException | ObjectCollectedException ignored) {}
    }
    private static String shortText(String s) {
        return s.length()<=512 ? s : s.substring(0,512)+"…";
    }
    private static String render(Value v) {
        if (v==null) return "null";
        if (v instanceof StringReference s) return "\""+shortText(s.value())+"\"";
        if (v instanceof ArrayReference a) return a.referenceType().name()+" · "+a.length();
        if (v instanceof ObjectReference o) return o.referenceType().name()+" #"+o.uniqueID();
        return v.toString();
    }
    private static String member(String name, Value value) {
        return "{\"name\":"+quote(name)+",\"value\":"+quote(render(value))+"}";
    }
    private static String variable(String name,String type, Value value) {
        StringJoiner fields = new StringJoiner(",","[","]");
        if (value instanceof ArrayReference a) {
            int i=0;
            for (Value v:a.getValues(0,Math.min(20,a.length()))) fields.add(member("["+(i++)+"]",v));
        } else if (value instanceof ObjectReference o && !(o instanceof StringReference)) {
            var fs=o.referenceType().allFields().stream().filter(f->!f.isStatic()).limit(20).toList();
            var values=o.getValues(fs);
            for (Field f:fs) fields.add(member(f.name(),values.get(f)));
        }
        return "{\"name\":"+quote(name)+",\"type\":"+quote(type)+",\"value\":"+quote(render(value))+
            ",\"fields\":"+fields+"}";
    }
    private static boolean condition(ThreadReference thread,String expression) {
        if (expression==null || expression.isBlank()) return true;
        try {
            Matcher match=CONDITION.matcher(expression.trim());
            if (!match.matches()) throw new IllegalArgumentException("Use a variable or a comparison such as speed > 2.");
            StackFrame frame=thread.frame(0);
            Value value;
            if ("this".equals(match.group(1))) value=frame.thisObject();
            else {
                LocalVariable var=frame.visibleVariableByName(match.group(1));
                if (var==null) throw new IllegalArgumentException("No local named "+match.group(1));
                value=frame.getValue(var);
            }
            if (match.group(2)!=null) {
                if (!(value instanceof ObjectReference o)) throw new IllegalArgumentException("Expected an object.");
                Field f=o.referenceType().fieldByName(match.group(2));
                if (f==null) throw new IllegalArgumentException("No field named "+match.group(2));
                value=o.getValue(f);
            }
            String op=match.group(3),rhs=match.group(4);
            if (op==null && value instanceof BooleanValue b) return b.value();
            if (op==null) throw new IllegalArgumentException("Expected a boolean or a comparison.");
            if (value instanceof PrimitiveValue n && !(value instanceof BooleanValue) && !(value instanceof CharValue)) {
                double l=n.doubleValue(),r=Double.parseDouble(rhs);
                return switch(op) {
                    case "==" -> l==r; case "!=" -> l!=r; case ">" -> l>r;
                    case ">=" -> l>=r; case "<" -> l<r; default -> l<=r;
                };
            }
            if ("==".equals(op)) return render(value).equals(rhs);
            if ("!=".equals(op)) return !render(value).equals(rhs);
            throw new IllegalArgumentException("Only numbers support ordering.");
        } catch (Exception e) {
            output("Paused to inspect the breakpoint condition "+expression+". "+e.getMessage()+"\n");
            return true;
        }
    }
    private void pause(ThreadReference thread,EventSet set,String reason) throws Exception {
        current=thread; pending=set;
        if (!requests.stepRequests().isEmpty()) requests.deleteEventRequests(new ArrayList<>(requests.stepRequests()));
        StringJoiner stack=new StringJoiner(",","[","]");
        int depth=0;
        for (StackFrame frame:thread.frames(0,Math.min(thread.frameCount(),48))) {
            Location l=frame.location();
            StringJoiner locals=new StringJoiner(",","[","]");
            if (depth++<12 && !frame.location().method().isNative()) {
                try {
                    ObjectReference self=frame.thisObject();
                    if (self!=null) locals.add(variable("this",self.referenceType().name(),self));
                    List<LocalVariable> vars=frame.visibleVariables().stream().limit(48).toList();
                    Map<LocalVariable,Value> values=frame.getValues(vars);
                    for (LocalVariable v:vars) locals.add(variable(v.name(),v.typeName(),values.get(v)));
                } catch (AbsentInformationException | InvalidStackFrameException | ObjectCollectedException ignored) {}
            }
            stack.add("{\"path\":"+quote(path(l))+",\"method\":"+quote(l.declaringType().name()+"."+l.method().name())+
                ",\"line\":"+l.lineNumber()+",\"locals\":"+locals+"}");
        }
        send("\"event\":\"paused\",\"reason\":"+quote(reason)+",\"thread\":"+quote(thread.name())+",\"frames\":"+stack);
    }
    private void command(String msg) {
        if (msg.startsWith("breakpoints")) {updatePoints(msg); return;}
        if (msg.equals("stop")) { stop=true; return; }
        if (msg.startsWith("input\t")) {
            try {child.getOutputStream().write(Base64.getDecoder().decode(msg.substring(6))); child.getOutputStream().flush();}
            catch (IOException e) { output("Program input closed.\n"); }
            return;
        }
        if (pending==null) return;
        if (!msg.equals("resume")) {
            int depth=switch(msg) {
                case "stepInto" -> StepRequest.STEP_INTO;
                case "stepOver" -> StepRequest.STEP_OVER;
                case "stepOut" -> StepRequest.STEP_OUT;
                default -> -1;
            };
            if (depth==-1) return;
            StepRequest s=requests.createStepRequest(current,StepRequest.STEP_LINE,depth);
            for (String exclude:SKIP) s.addClassExclusionFilter(exclude);
            s.addCountFilter(1);
            s.setSuspendPolicy(EventRequest.SUSPEND_ALL); s.enable();
        }
        pending.resume(); pending=null; current=null;
    }
    private void listen() throws Exception {
        requests=vm.eventRequestManager();
        var prepare=requests.createClassPrepareRequest();
        for (String exclude:SKIP) prepare.addClassExclusionFilter(exclude);
        prepare.setSuspendPolicy(EventRequest.SUSPEND_ALL); prepare.enable();
        var exceptions=requests.createExceptionRequest(null,false,true);
        exceptions.setSuspendPolicy(EventRequest.SUSPEND_ALL); exceptions.enable();
        for (ReferenceType t:vm.allClasses()) if (t.isPrepared() && t.name().equals(entry)) install(t);
        while (!stop) {
            String cmd=pending==null?messages.poll():messages.poll(100,TimeUnit.MILLISECONDS);
            if (cmd!=null) command(cmd);
            if (pending!=null || stop) continue;
            EventSet events=vm.eventQueue().remove(60);
            if (events==null) continue;
            for (Event event:events) {
                if (event instanceof VMDeathEvent || event instanceof VMDisconnectEvent) return;
                if (event instanceof ClassPrepareEvent e) install(e.referenceType());
                if (pending!=null) continue;
                if (event instanceof BreakpointEvent e && condition(e.thread(),(String)e.request().getProperty("condition")))
                    pause(e.thread(),events,"Breakpoint");
                else if (event instanceof StepEvent e) pause(e.thread(),events,"Step");
                else if (event instanceof ExceptionEvent e) pause(e.thread(),events,"Uncaught "+e.exception().referenceType().name());
            }
            if (pending==null) events.resume();
        }
    }
    private int start(String[] args) throws Exception {
        entry=args[1];
        String initial=input.readLine();
        if (initial==null || initial.equals("stop")) return 130;
        updatePoints(initial);
        atEntry=points.isEmpty();
        ListeningConnector connector=Bootstrap.virtualMachineManager().listeningConnectors().stream()
            .filter(c -> c.name().equals("com.sun.jdi.SocketListen")).findFirst().orElseThrow();
        var config=connector.defaultArguments();
        config.get("localAddress").setValue("127.0.0.1");
        config.get("timeout").setValue("12000");
        String address=connector.startListening(config);
        List<String> argv=new ArrayList<>(List.of(Path.of(System.getProperty("java.home"),"bin","java").toString(),
            "-agentlib:jdwp=transport=dt_socket,server=n,suspend=y,address="+address,"-ea","-cp"));
        argv.addAll(List.of(args));
        child=new ProcessBuilder(argv).start();
        Runtime.getRuntime().addShutdownHook(new Thread(this::terminate));
        Thread out=pump(child.getInputStream()),err=pump(child.getErrorStream());
        background(() -> {
            try {
                String line;
                while ((line=input.readLine())!=null) messages.put(line);
            } catch (Exception ignored) {}
            finally { messages.offer("stop"); }
        });
        try { vm=connector.accept(config); }
        finally { connector.stopListening(config); }
        try { listen(); } catch (VMDisconnectedException ignored) {}
        if (stop) terminate();
        int status=child.waitFor();
        out.join(1000); err.join(1000);
        return stop?130:status;
    }
    private void terminate() {
        Process p=child;
        if (p!=null && p.isAlive()) {
            p.descendants().forEach(ProcessHandle::destroyForcibly);
            p.destroyForcibly();
        }
    }
    public static void main(String[] args) {
        ImpulseProbe probe=new ImpulseProbe();
        int code=1;
        try {code=probe.start(args);}
        catch (Exception e) { output("Debugger stopped. "+e+"\n"); }
        finally { probe.terminate(); }
        System.exit(code);
    }
}
