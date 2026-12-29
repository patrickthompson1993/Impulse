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
    private record Point(String path, int line, String condition, String logMessage, int hitCount) {}
    private final Map<Point,Long> hits=new HashMap<>();
    private int pauseId;
    private final List<Point> points = new ArrayList<>();
    private final BlockingQueue<String> messages = new LinkedBlockingQueue<>(256);
    private final BufferedReader input = new BufferedReader(new InputStreamReader(System.in, StandardCharsets.UTF_8));
    private final List<BreakpointRequest> temporary = new ArrayList<>();
    private final Set<String> installed = new HashSet<>();
    private volatile Process child;
    private VirtualMachine vm;
    private EventRequestManager requests;
    private ThreadReference current;
    private EventSet pending;
    private final List<ThreadReference> suspended=new ArrayList<>();
    private String threadChoices="[]", pauseReason="", exceptionMode="uncaught";
    private boolean hasMoreThreads;
    private ExceptionRequest exceptionRequest;
    private Location caughtAt;
    private boolean atEntry;
    private boolean attached;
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
        boolean rich=parts[0].equals("breakpoints2");
        int stride=rich?5:3;
        int first=1;
        if (rich && parts.length>1 && parts[1].startsWith("@")) {
            exceptions(parts[1].substring(1));
            first=2;
        }
        for (int i=first; i+stride<=parts.length && points.size()<1000; i+=stride) {
            points.add(new Point(decode(parts[i]),Integer.parseInt(parts[i+1]),decode(parts[i+2]),
                rich?decode(parts[i+3]):"",rich?Integer.parseInt(parts[i+4]):0));
        }
        hits.keySet().retainAll(points);
        if (requests!=null) {
            List<BreakpointRequest> permanent = new ArrayList<>(requests.breakpointRequests());
            permanent.removeAll(temporary);
            if (!permanent.isEmpty()) requests.deleteEventRequests(permanent);
            atEntry=false;
            installLoaded();
        }
    }
    private static String path(Location l) {
        try { return l.sourcePath().replace('\\', '/'); }
        catch (AbsentInformationException x) { return ""; }
    }
    private static boolean matches(String requested, String source) {
        return requested.equals(source) || requested.endsWith("/"+source);
    }
    private void installLoaded() {
        if (points.isEmpty()) return;
        outer: for (ReferenceType type:vm.allClasses()) {
            if (!type.isPrepared() || type instanceof ArrayType) continue;
            for (String prefix:SKIP)
                if (type.name().startsWith(prefix.substring(0,prefix.length()-1))) continue outer;
            install(type);
        }
    }
    private void breakpoint(Location l, Point point) {
        if (!installed.add(l.declaringType().name()+"#"+l.method().name()+l.method().signature()+"@"+l.codeIndex())) return;
        BreakpointRequest b=requests.createBreakpointRequest(l);
        if (point!=null) b.putProperty("point",point);
        b.setSuspendPolicy(EventRequest.SUSPEND_ALL); b.enable();
    }
    private void install(ReferenceType type) {
        try {
            if (atEntry && type.name().equals(entry)) {
                for (Method m:type.methodsByName("main")) if (m.isStatic() && !m.isSynthetic()) {
                    List<Location> lines=m.allLineLocations();
                    if (!lines.isEmpty()) { breakpoint(lines.get(0),null); atEntry=false; break; }
                }
            }
            if (points.isEmpty()) return;
            List<String> paths=type.sourcePaths(null);
            for (Point p:points) {
                boolean exact=paths.stream().anyMatch(s -> matches(p.path,s));
                if (!exact && paths.stream().noneMatch(s -> matches(p.path,Path.of(s).getFileName().toString()))) continue;
                // Kotlin can emit several bytecode ranges for the same source
                // line around an inline function. Stop once per method, while
                // keeping distinct lambdas and methods on that line debuggable.
                Set<Method> bound = new HashSet<>();
                for (Location l:type.locationsOfLine(p.line)) {
                    if ((matches(p.path,path(l)) || !exact && matches(p.path,l.sourceName())) && bound.add(l.method()))
                        breakpoint(l,p);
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
    // A deliberately read-only expression language. Values stay in this
    // process and field/array reads use JDI. Never invoke a method, constructor,
    // getter or toString in the suspended VM, even for formatting or equality.
    private static final class Expression {
        private static final Pattern TOKEN = Pattern.compile(
                "[\\p{javaJavaIdentifierStart}][\\p{javaJavaIdentifierPart}]*+|"
              + "0[xX][0-9a-fA-F]++[lL]?|0[bB][01]++[lL]?|"
              + "(?:[0-9]++(?:\\.[0-9]*+)?|\\.[0-9]++)(?:[eE][+-]?[0-9]++)?[lLfFdD]?|"
              + "\"(?:[^\"\\\\]++|\\\\.)*+\"|'(?:[^'\\\\]++|\\\\.)*+'|"
              + ">>>|>>|<<|==|!=|>=|<=|&&|\\|\\||[()\\[\\].?!:+*/%~&|^<>-]");
        private final StackFrame frame;
        private final String text;
        private final Matcher scanner;
        private String token;
        private int position, end, count;
        Expression(StackFrame frame, String text) {
            this.frame=frame;
            this.text=text;
            this.scanner=TOKEN.matcher(text);
        }
        private IllegalArgumentException error(String message) {
            return new IllegalArgumentException(message+" (column "+(position+1)+")");
        }
        private void next() {
            while (end<text.length() && Character.isWhitespace(text.charAt(end))) end++;
            position=end;
            if (end==text.length()) {token="";return;}
            if (text.startsWith("++",position)||text.startsWith("--",position))
                throw error("Increment and decrement change state. Use + 1 or - 1.");
            if (++count>256) throw error("Split the expression into smaller watches.");
            if (!scanner.region(end,text.length()).lookingAt())
                throw error("Use a read-only expression. Assignments are disabled.");
            token=scanner.group();
            end=scanner.end();
        }
        private boolean take(String expected) {
            if (!token.equals(expected)) return false;
            next(); return true;
        }
        private void expect(String expected) {
            if (!take(expected)) throw error("Expected "+expected+".");
        }
        private boolean identifier() {return !token.isEmpty() && Character.isJavaIdentifierStart(token.codePointAt(0));}
        private static Object unwrap(Value v) {
            if (v instanceof BooleanValue b) return b.value();
            if (v instanceof ByteValue b) return b.value();
            if (v instanceof ShortValue s) return s.value();
            if (v instanceof CharValue c) return c.value();
            if (v instanceof IntegerValue i) return i.value();
            if (v instanceof LongValue l) return l.value();
            if (v instanceof FloatValue f) return f.value();
            if (v instanceof DoubleValue d) return d.value();
            if (v instanceof StringReference s) return s.value();
            return v;
        }
        private static String renderResult(Object v, boolean literal) {
            if (v instanceof ObjectReference o) return render(o);
            if (v instanceof String s && literal) return "\""+shortText(s)+"\"";
            if (v instanceof Character c && literal) return "'"+c+"'";
            return shortText(String.valueOf(v));
        }
        private static String type(Object v) {
            if (v==null) return "null";
            if (v instanceof ObjectReference o) return o.referenceType().name();
            if (v instanceof String) return "String";
            if (v instanceof Character) return "char";
            if (v instanceof Integer) return "int";
            return v.getClass().getSimpleName().toLowerCase(Locale.ROOT);
        }
        private Object variable(String key) {
            boolean noInfo=false;
            if (key.equals("this")) {
                if (frame.thisObject()==null) throw error("This frame has no receiver.");
                return frame.thisObject();
            }
            try {
                LocalVariable local=frame.visibleVariableByName(key);
                if (local!=null) return unwrap(frame.getValue(local));
            } catch (AbsentInformationException e) { noInfo=true; }
            ObjectReference self=frame.thisObject();
            ReferenceType owner=frame.location().declaringType();
            Field field=owner.fieldByName(key);
            if (field!=null && field.isStatic()) return unwrap(owner.getValue(field));
            if (field!=null && self!=null) return unwrap(self.getValue(field));
            throw error(noInfo?"No local information. Compile with debug information.":"No visible variable or field named "+key+".");
        }
        private Object field(Object receiver,String key) {
            if (receiver==null) throw error("Cannot read "+key+" on null.");
            if (receiver instanceof ArrayReference a && (key.equals("length")||key.equals("size"))) return a.length();
            if (receiver instanceof String s && key.equals("length")) return s.length();
            if (!(receiver instanceof ObjectReference o)) throw error("No readable "+key+" field on "+type(receiver)+".");
            Field f=o.referenceType().fieldByName(key);
            if (f==null) throw error("No field named "+key+". Getters are disabled.");
            return unwrap(f.isStatic()?f.declaringType().getValue(f):o.getValue(f));
        }
        private Object index(Object receiver,Object key) {
            Number n=number(key);
            if (n instanceof Float || n instanceof Double || n.longValue()<0 || n.longValue()>Integer.MAX_VALUE)
                throw error("Use a nonnegative integer index.");
            int i=n.intValue();
            if (receiver instanceof ArrayReference a && i<a.length()) return unwrap(a.getValue(i));
            if (receiver instanceof String s && i<s.length()) return s.charAt(i);
            if (receiver instanceof ArrayReference || receiver instanceof String) throw error("Index "+i+" is out of range.");
            throw error("Index an array or a string.");
        }
        private static int precedence(String token) {
            return switch (token) {
                case "||" -> 2;
                case "&&" -> 3;
                case "|" -> 4;
                case "^" -> 5;
                case "&" -> 6;
                case "==","!=" -> 7;
                case "<","<=",">",">=" -> 8;
                case "<<",">>",">>>" -> 9;
                case "+","-" -> 10;
                case "*","/","%" -> 11;
                default -> -1;
            };
        }
        private boolean bool(Object obj) {
            if (obj instanceof Boolean b) return b;
            throw error("Expected a boolean. Try a comparison like speed > 2.");
        }
        private Number number(Object obj) {
            if (obj instanceof Character c) return (int)c;
            if (obj instanceof Number n) return n;
            throw error("Expected a number. Got "+type(obj)+".");
        }
        private static boolean numeric(Object obj) {return obj instanceof Character || obj instanceof Number;}
        private Object literal(String text) {
            if (text.startsWith("\"")||text.startsWith("'")) {
                String value=text.substring(1,text.length()-1).translateEscapes();
                if (text.startsWith("\"")) return value;
                if (value.length()!=1) throw error("A character literal needs one character.");
                return value.charAt(0);
            }
            String raw=text.toLowerCase(Locale.ROOT);
            try {
                int radix=raw.startsWith("0x")?16:raw.startsWith("0b")?2:10;
                if (radix==10) {
                    if (raw.endsWith("f")) return Float.parseFloat(raw);
                    if (raw.endsWith("d") || raw.contains(".") || raw.contains("e")) return Double.parseDouble(raw);
                }
                boolean wide=raw.endsWith("l");
                String digits=raw.substring(radix==10?0:2,raw.length()-(wide?1:0));
                long value=Long.parseLong(digits,radix);
                if (wide || value>Integer.MAX_VALUE) return value;
                return (int)value;
            } catch (NumberFormatException e) {throw error("Check this number and its range.");}
        }
        private Object binary(Object left,String op,Object right) {
            if (op.equals("+") && (left instanceof String || right instanceof String)) {
                String a=left instanceof String s?s:renderResult(left,false);
                String b=right instanceof String s?s:renderResult(right,false);
                if (a.length()>8192-b.length()) throw error("String result exceeds 8,192 characters.");
                return a+b;
            }
            if ((op.equals("==") || op.equals("!=")) && !(numeric(left) && numeric(right))) {
                // Strings compare by content. Other object references compare
                // by JDI identity, with no equals() call inside the debuggee.
                return op.equals("==")==Objects.equals(left,right);
            }
            if (left instanceof Boolean l && right instanceof Boolean r)
                return switch (op) {
                    case "&&","&" -> l && r;
                    case "||","|" -> l || r;
                    case "^" -> l ^ r;
                    default -> throw error("That operation needs numbers.");
                };
            Number a=number(left),b=number(right);
            boolean floating=a instanceof Float || b instanceof Float || a instanceof Double || b instanceof Double;
            if (floating) {
                boolean wide=a instanceof Double || b instanceof Double;
                double x=wide?a.doubleValue():a.floatValue(), y=wide?b.doubleValue():b.floatValue();
                switch(op) {
                    case "==": return x==y; case "!=": return x!=y;
                    case "<": return x<y; case ">": return x>y; case "<=": return x<=y; case ">=": return x>=y;
                }
                double v=switch(op) {
                    case "+" -> x+y; case "-" -> x-y; case "*" -> x*y; case "/" -> x/y; case "%" -> x%y;
                    default -> throw error("Expected integer operands.");
                };
                if (wide) return v;
                return (float)v;
            }
            long x=a.longValue(),y=b.longValue();
            switch(op) {
                case "==": return x==y; case "!=": return x!=y;
                case "<": return x<y; case ">": return x>y; case "<=": return x<=y; case ">=": return x>=y;
            }
            if (!(a instanceof Long) && (op.equals("<<") || op.equals(">>") || op.equals(">>>")))
                return switch(op) {case "<<" -> (int)x<<y; case ">>" -> (int)x>>y; default -> (int)x>>>y;};
            if (y==0 && (op.equals("/") || op.equals("%"))) throw error("Cannot divide by zero.");
            long value=switch(op) {
                case "+" -> x+y; case "-" -> x-y; case "*" -> x*y; case "/" -> x/y; case "%" -> x%y;
                case "&" -> x&y; case "|" -> x|y; case "^" -> x^y;
                case "<<" -> x<<y; case ">>" -> x>>y; case ">>>" -> x>>>y;
                default -> throw error("Check the operand types.");
            };
            if (a instanceof Long || b instanceof Long) return value;
            return (int)value;
        }
        private Object primary(boolean read,int depth) {
            Object value=null;
            String key=token;
            if (take("(")) {
                value=parse(1,read,depth+1);
                expect(")");
            } else if (take("-") || take("+") || take("!") || take("~")) {
                Object rhs=parse(12,read,depth+1);
                if (read) value=switch(key) {
                    case "!" -> !bool(rhs);
                    case "~" -> binary(-1,"^",rhs);
                    case "-" -> binary(-1,"*",number(rhs));
                    default -> binary(0,"+",number(rhs));
                };
            } else if (identifier()) {
                next();
                if (take("(")) throw error("Calling methods is disabled. Inspect a field or value instead.");
                if (read) value=switch (key) {
                    case "true" -> true; case "false" -> false; case "null" -> null;
                    default -> variable(key);
                };
            } else if (!key.isEmpty() && (Character.isDigit(key.charAt(0)) || key.startsWith("\"") ||
                    key.startsWith("'") || key.startsWith(".") && key.length()>1)) {
                value=literal(key);
                next();
            } else throw error("Expected a name, number or literal.");
            while (true) {
                if (take("[")) {
                    Object sub=parse(1,read,depth+1);
                    expect("]");
                    if (read) value=index(value,sub);
                } else if (take(".")) {
                    if (!identifier()) throw error("Choose a field after the dot.");
                    String name=token;
                    next();
                    if (token.equals("(")) throw error("Calling methods is disabled. Inspect a field or value instead.");
                    if (read) value=field(value,name);
                } else break;
            }
            return value;
        }
        private Object parse(int minimum,boolean read,int depth) {
            if (depth>48) throw error("Too many levels of nested expressions.");
            Object value=primary(read,depth);
            while (precedence(token)>=minimum) {
                String operator=token;
                int level=precedence(operator);
                next();
                boolean skip=read && (operator.equals("&&") && !bool(value) || operator.equals("||") && bool(value));
                Object right=parse(level+1,read&&!skip,depth+1);
                if (read && !skip) value=binary(value,operator,right);
            }
            if (minimum==1 && take("?")) {
                boolean yes=read && bool(value);
                Object first=parse(1,yes,depth+1);
                expect(":");
                Object second=parse(1,read&&!yes,depth+1);
                if (read) value=yes?first:second;
            }
            return value;
        }
        Object evaluate() {
            next();
            Object v=parse(1,true,0);
            if (!token.isEmpty()) throw error("Unexpected "+token+". Assignments and calls are disabled.");
            return v;
        }
        boolean condition() {return bool(evaluate());}
    }
    private static String detail(Exception error) {
        return shortText(Objects.requireNonNullElse(error.getMessage(), error.getClass().getSimpleName()));
    }
    private boolean shouldPause(ThreadReference thread,Point point) {
        if (point==null) return true;
        long n=hits.merge(point,1L,Long::sum);
        if (point.hitCount>1 && n%point.hitCount!=0) return false;
        String where=point.path+":"+point.line+" · ";
        try {
            StackFrame frame=thread.frame(0);
            if (!point.condition.isBlank() && !new Expression(frame,point.condition).condition()) return false;
            if (point.logMessage.isBlank()) return true;
            output("[log] "+where+interpolate(point.logMessage,frame)+"\n");
        } catch (Exception e) {
            output("[debug] "+where+detail(e)+"\n");
            return point.logMessage.isBlank();
        }
        return false;
    }
    private static String interpolate(String template,StackFrame frame) {
        StringBuilder out=new StringBuilder();
        int count=0;
        for (int i=0;i<template.length();) {
            char c=template.charAt(i++);
            if ((c=='{'||c=='}') && i<template.length() && template.charAt(i)==c) {
                i++;
                out.append(c);
            } else if (c=='{') {
                if (++count>16) throw new IllegalArgumentException("Use at most 16 expressions per logpoint.");
                int start=i;
                char quoted=0;
                for (;i<template.length();i++) {
                    char ch=template.charAt(i);
                    if (quoted!=0) {
                        if (ch=='\\') i++;
                        else if (ch==quoted) quoted=0;
                    } else if (ch=='\'' || ch=='"') quoted=ch;
                    else if (ch=='}') break;
                }
                if (i>=template.length()) throw new IllegalArgumentException("Missing } in the log message. Write {{ for a literal brace.");
                Object result=new Expression(frame,template.substring(start,i++)).evaluate();
                out.append(Expression.renderResult(result,false));
            } else out.append(c);
        }
        return out.toString();
    }
    private void evaluate(String msg) {
        String[] fields=msg.split("\t",-1);
        if (fields.length<5 || fields.length>36) return;
        int request=Integer.parseInt(fields[1]), id=Integer.parseInt(fields[2]), frame=Integer.parseInt(fields[3]);
        if (id!=pauseId || frame<0 || frame>47) return;
        StringJoiner values=new StringJoiner(",","[","]");
        for (int i=4;i<fields.length;i++) {
            try {
                Object value=new Expression(current.frame(frame),decode(fields[i])).evaluate();
                values.add("{\"value\":"+quote(Expression.renderResult(value,true))+",\"type\":"+quote(Expression.type(value))+"}");
            } catch (Exception error) {
                values.add("{\"error\":"+quote(detail(error))+"}");
            }
        }
        send("\"event\":\"evaluated\",\"request\":"+request+",\"pause\":"+id+",\"frame\":"+frame+",\"results\":"+values);
    }
    // Bind just the requested source line in prepared classes. If a blank
    // line or unloaded class has no executable locations we stay suspended.
    // A one-shot request is separate from user breakpoints and conditions.
    private void runToCursor(String source, int line) {
        String base = source.substring(source.lastIndexOf('/')+1);
        Set<Location> targets = new LinkedHashSet<>();
        Set<String> matches = new HashSet<>();
        outer: for (ReferenceType type : vm.allClasses()) {
            if (!type.isPrepared() || type instanceof ArrayType) continue;
            for (String excluded : SKIP)
                if (type.name().startsWith(excluded.substring(0,excluded.length()-1))) continue outer;
            try {
                if (!type.sourceNames(null).contains(base)) continue;
                for (Location loc : type.locationsOfLine(line)) {
                    String origin = path(loc);
                    if (!base.equals(loc.sourceName())) continue;
                    // Also support a project root that is a package directory.
                    if (!source.equals(base) && !matches(source,origin) && !origin.equals(base)) continue;
                    matches.add(origin);
                    targets.add(loc);
                }
            } catch (AbsentInformationException | ClassNotPreparedException | ObjectCollectedException ignored) {}
        }
        if (targets.isEmpty() || matches.size()!=1 || targets.size()>256) {
            send("\"event\":\"cursorRejected\",\"message\":\"Choose an executable line in a single loaded source file. The program is still paused.\"");
            return;
        }
        for (Location loc : targets) {
            BreakpointRequest b=requests.createBreakpointRequest(loc);
            b.addThreadFilter(current);
            b.setSuspendPolicy(EventRequest.SUSPEND_ALL);
            temporary.add(b);
            b.enable();
        }
        send("\"event\":\"cursorRunning\"");
        resumePaused();
    }
    private void exceptions(String mode) {
        if (!Set.of("off","caught","uncaught","all").contains(mode)) return;
        exceptionMode=mode;
        if (requests==null) return;
        if (exceptionRequest!=null) {
            requests.deleteEventRequest(exceptionRequest);
            exceptionRequest=null;
        }
        if ("off".equals(mode)) return;
        exceptionRequest=requests.createExceptionRequest(null,!"uncaught".equals(mode),!"caught".equals(mode));
        exceptionRequest.setSuspendPolicy(EventRequest.SUSPEND_ALL);
        exceptionRequest.enable();
    }
    private static String exceptionReason(ExceptionEvent e) {
        ObjectReference value=e.exception();
        String reason=(e.catchLocation()==null?"Uncaught ":"Caught ")+value.referenceType().name();
        try {
            for (Field field:value.referenceType().allFields()) {
                if (field.name().equals("detailMessage") && field.declaringType().name().equals("java.lang.Throwable")
                        && value.getValue(field) instanceof StringReference text && !text.value().isEmpty())
                    return reason+" · "+shortText(text.value());
            }
        } catch (ObjectCollectedException | ClassNotPreparedException ignored) {}
        return reason;
    }
    private static boolean applicationFrame(Location location) {
        if (location.lineNumber()<1) return false;
        String name=location.declaringType().name();
        for (String skip:SKIP)
            if (name.startsWith(skip.substring(0,skip.length()-1))) return false;
        return true;
    }
    // Do not interrupt startup on internal exceptions handled by the JDK or
    // Kotlin runtime. An uncaught exception always remains eligible.
    private boolean inspectException(ExceptionEvent event) {
        if (!event.request().equals(exceptionRequest)) return false;
        if (event.catchLocation()==null || applicationFrame(event.location())
                || applicationFrame(event.catchLocation())) return true;
        try {
            for (StackFrame f:event.thread().frames(0,Math.min(event.thread().frameCount(),32)))
                if (applicationFrame(f.location())) return true;
        } catch (IncompatibleThreadStateException | ObjectCollectedException ignored) {}
        return false;
    }
    private static String status(int status) {
        return switch (status) {
            case ThreadReference.THREAD_STATUS_RUNNING -> "Runnable";
            case ThreadReference.THREAD_STATUS_SLEEPING -> "Sleeping";
            case ThreadReference.THREAD_STATUS_MONITOR -> "Blocked";
            case ThreadReference.THREAD_STATUS_WAIT -> "Waiting";
            default -> "Suspended";
        };
    }
    // One stable list per suspension. The event thread is always first, even
    // when it is a virtual thread omitted from VirtualMachine.allThreads().
    private void collectThreads(ThreadReference eventThread) {
        suspended.clear();
        hasMoreThreads=false;
        StringJoiner rows=new StringJoiner(",","[","]");
        List<ThreadReference> all=new ArrayList<>();
        if (eventThread!=null) all.add(eventThread);
        for (ThreadReference t:vm.allThreads()) if (!t.equals(eventThread)) all.add(t);
        int best=-1;
        for (ThreadReference t:all) {
            if (suspended.size()>=128) { hasMoreThreads=true; break; }
            try {
                int count=t.frameCount();
                if (count<1) continue;
                String name=t.name();
                int state=t.status();
                var frames=t.frames(0,Math.min(count,16));
                Location top=frames.get(0).location();
                boolean user=false;
                for (StackFrame frame:frames) if (applicationFrame(frame.location())) {
                    top=frame.location();
                    user=true;
                    break;
                }
                int rank=(t.equals(eventThread)?100:0)+(user?10:0)+(name.equals("main")?2:0)+
                    (state==ThreadReference.THREAD_STATUS_RUNNING?1:0);
                String method=top.declaringType().name()+"."+top.method().name();
                rows.add("{\"name\":"+quote(shortText(name))+",\"status\":"+quote(status(state))+
                    ",\"method\":"+quote(shortText(method))+"}");
                suspended.add(t);
                if (rank>best) { best=rank; current=t; }
            } catch (IncompatibleThreadStateException | InvalidStackFrameException | ObjectCollectedException ignored) {}
        }
        threadChoices=rows.toString();
    }
    private void resumePaused() {
        // A Pause command owns one VM suspend, not the suspended event set
        // that may already be queued when the command arrives.
        if (pending==null) vm.resume(); else pending.resume();
        current=null;
        pending=null;
        caughtAt=null;
        suspended.clear();
        threadChoices="[]";
    }
    private void pause(ThreadReference thread,EventSet set,String reason) throws IncompatibleThreadStateException {
        if (!temporary.isEmpty()) {
            requests.deleteEventRequests(new ArrayList<>(temporary));
            temporary.clear();
        }
        if (!requests.stepRequests().isEmpty()) requests.deleteEventRequests(new ArrayList<>(requests.stepRequests()));
        collectThreads(thread);
        if (current==null) {
            output("No stack frames available. Continuing the JVM.\n");
            if (set==null) vm.resume();
            caughtAt=null;
            return;
        }
        pauseReason=reason;
        pending=set;
        snapshot(current);
    }
    private void snapshot(ThreadReference thread) throws IncompatibleThreadStateException {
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
        pauseId=pauseId>=2000000000?1:pauseId+1;
        current=thread;
        String handler=caughtAt==null?"":",\"handler\":{\"path\":"+quote(path(caughtAt))+
            ",\"line\":"+caughtAt.lineNumber()+"}";
        send("\"event\":\"paused\",\"pause\":"+pauseId+",\"reason\":"+quote(pauseReason)+
            ",\"thread\":"+quote(shortText(thread.name()))+",\"threadIndex\":"+suspended.indexOf(thread)+
            ",\"threads\":"+threadChoices+",\"moreThreads\":"+hasMoreThreads+handler+",\"frames\":"+stack);
    }
    private void command(String msg) throws IncompatibleThreadStateException {
        if (msg.startsWith("breakpoints")) {updatePoints(msg); return;}
        if (msg.startsWith("exceptions\t")) {exceptions(msg.substring(11)); return;}
        if (msg.equals("stop")) { stop=true; return; }
        if (msg.equals("pause")) {
            if (current==null) { vm.suspend(); pause(null,null,"Paused by user"); }
            return;
        }
        if (msg.startsWith("input\t")) {
            if (attached) return;
            try {child.getOutputStream().write(Base64.getDecoder().decode(msg.substring(6))); child.getOutputStream().flush();}
            catch (IOException e) { output("Program input closed.\n"); }
            return;
        }
        if (current==null) return;
        if (msg.startsWith("thread\t")) {
            String[] fields=msg.split("\t",-1);
            if (fields.length!=3 || Integer.parseInt(fields[1])!=pauseId) return;
            int index=Integer.parseInt(fields[2]);
            if (index>=0 && index<suspended.size()) snapshot(suspended.get(index));
            return;
        }
        if (msg.startsWith("evaluate\t")) { evaluate(msg); return; }
        if (msg.startsWith("runToCursor\t")) {
            String[] fields=msg.split("\t",-1);
            runToCursor(decode(fields[1]), Integer.parseInt(fields[2]));
            return;
        }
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
        resumePaused();
    }
    private void listen() throws Exception {
        requests=vm.eventRequestManager();
        var prepare=requests.createClassPrepareRequest();
        for (String exclude:SKIP) prepare.addClassExclusionFilter(exclude);
        prepare.setSuspendPolicy(EventRequest.SUSPEND_ALL); prepare.enable();
        exceptions(exceptionMode);
        if (attached) {
            installLoaded();
            send("\"event\":\"attached\"");
            // Pair our own suspend only. A suspended VMStartEvent is resumed
            // by the event loop after class preparation has been subscribed.
            vm.resume();
        } else for (ReferenceType t:vm.allClasses()) if (t.isPrepared() && t.name().equals(entry)) install(t);
        while (!stop) {
            String cmd=current==null?messages.poll():messages.poll(100,TimeUnit.MILLISECONDS);
            if (cmd!=null) command(cmd);
            if (current!=null || stop) continue;
            EventSet events=vm.eventQueue().remove(60);
            if (events==null) continue;
            for (Event event:events) {
                if (event instanceof VMDeathEvent || event instanceof VMDisconnectEvent) return;
                if (event instanceof ClassPrepareEvent e) install(e.referenceType());
                if (pending!=null) continue;
                if (event instanceof BreakpointEvent e && shouldPause(e.thread(),(Point)e.request().getProperty("point")))
                    pause(e.thread(),events,temporary.contains(e.request())?"Run to Cursor":"Breakpoint");
                else if (event instanceof StepEvent e) pause(e.thread(),events,"Step");
                else if (event instanceof ExceptionEvent e && inspectException(e)) {
                    caughtAt=e.catchLocation();
                    pause(e.thread(),events,exceptionReason(e));
                }
            }
            if (pending==null) events.resume();
        }
    }
    private void readCommands() {
        background(() -> {
            try {
                String line;
                while ((line=input.readLine())!=null) messages.put(line);
            } catch (Exception ignored) {}
            finally { messages.offer("stop"); }
        });
    }
    // Attach only to a user-selected localhost JDWP listener. The process
    // belongs to the caller and never becomes this probe's child.
    private int attach(String[] args) throws Exception {
        int port=Integer.parseInt(args[1]);
        if (args.length!=2 || port<1 || port>65535) throw new IllegalArgumentException("Choose a local debugger port.");
        attached=true;
        AttachingConnector connector=Bootstrap.virtualMachineManager().attachingConnectors().stream()
            .filter(c -> c.name().equals("com.sun.jdi.SocketAttach")).findFirst().orElseThrow();
        var config=connector.defaultArguments();
        config.get("hostname").setValue("127.0.0.1");
        config.get("port").setValue(String.valueOf(port));
        config.get("timeout").setValue("5000");
        readCommands();
        try { vm=connector.attach(config); }
        catch (IOException e) {
            output("Could not attach to 127.0.0.1:"+port+". Check that your JVM is listening for JDWP and has no other debugger.\n");
            return 1;
        }
        try {
            vm.suspend();
            output("Attached to "+vm.name()+" "+vm.version()+" on 127.0.0.1:"+port+".\n");
            listen();
        } catch (VMDisconnectedException ignored) {}
        finally {
            try { vm.dispose(); } catch (VMDisconnectedException ignored) {}
        }
        return 0;
    }
    private int start(String[] args) throws Exception {
        entry=args[1];
        String initial=input.readLine();
        if (initial==null || initial.equals("stop")) return 130;
        updatePoints(initial);
        if (args[0].equals("--attach")) return attach(args);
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
        readCommands();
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
