// SPDX-License-Identifier: Apache-2.0
// Loaded by one explicitly requested Maven invocation. Nothing is installed in
// the user's repository, Maven distribution, project or settings.
package io.impulse.ide;

import java.io.File;
import java.nio.charset.StandardCharsets;
import java.nio.file.Files;
import java.nio.file.Path;
import java.nio.file.Paths;
import java.nio.file.StandardOpenOption;
import java.util.*;
import org.apache.maven.eventspy.AbstractEventSpy;
import org.apache.maven.execution.ExecutionEvent;
import org.apache.maven.execution.MavenSession;
import org.apache.maven.model.Dependency;
import org.apache.maven.model.Plugin;
import org.apache.maven.project.MavenProject;
import org.codehaus.plexus.util.xml.Xpp3Dom;

public final class ImpulseMaven extends AbstractEventSpy {
    private final Map<String,List<String>> runtime = new LinkedHashMap<>();
    private final Map<String,List<String>> compile = new LinkedHashMap<>();
    private final Map<String,List<String>> test = new LinkedHashMap<>();
    private final Set<String> classpath = new LinkedHashSet<>();

    private static String name(MavenProject project) {
        return project.getGroupId() + ":" + project.getArtifactId();
    }
    private static String json(Object value) {
        if (value instanceof Collection<?>) {
            StringJoiner out = new StringJoiner(",", "[", "]");
            for (Object row : (Collection<?>)value) out.add(json(row));
            return out.toString();
        }
        StringBuilder out = new StringBuilder("\"");
        for (char c : value.toString().toCharArray()) {
            if (c == '"' || c == '\\') out.append('\\');
            if (c < 32) out.append(String.format("\\u%04x", (int)c));
            else out.append(c);
        }
        return out.append('"').toString();
    }
    private static String relative(Path root, String text) {
        Path path = Paths.get(text).toAbsolutePath().normalize();
        return path.startsWith(root) ? root.relativize(path).toString().replace(File.separatorChar, '/') : null;
    }
    private static Collection<String> roots(Path root, MavenProject project, boolean tests) {
        Set<String> paths = new LinkedHashSet<>();
        List<String> dirs = new ArrayList<>(tests ? project.getTestCompileSourceRoots() : project.getCompileSourceRoots());
        // Kotlin projects can leave their defaults off the Java source list.
        File kotlin = new File(project.getBasedir(), tests ? "src/test/kotlin" : "src/main/kotlin");
        if (kotlin.isDirectory()) dirs.add(kotlin.getAbsolutePath());
        for (String dir : dirs) {
            String path = relative(root, dir);
            if (path != null) paths.add(path);
        }
        return paths;
    }
    private static String mainClass(MavenProject project) {
        for (Plugin plugin : project.getBuildPlugins()) {
            String id = plugin.getArtifactId();
            if (!id.equals("maven-jar-plugin") && !id.equals("spring-boot-maven-plugin") && !id.equals("exec-maven-plugin")) continue;
            Object configuration = plugin.getConfiguration();
            if (!(configuration instanceof Xpp3Dom)) continue;
            Xpp3Dom node = (Xpp3Dom)configuration;
            String[] route = id.equals("maven-jar-plugin") ? new String[]{"archive","manifest","mainClass"} : new String[]{"mainClass"};
            for (String key : route) if (node != null) node = node.getChild(key);
            if (node != null && node.getValue() != null && !node.getValue().contains("${")) return node.getValue().trim();
        }
        return project.getProperties().getProperty("start-class", "").trim();
    }
    private static String release(MavenProject project) {
        String release = project.getProperties().getProperty("maven.compiler.release", "");
        for (Plugin plugin : project.getBuildPlugins()) {
            if (!plugin.getArtifactId().equals("maven-compiler-plugin") || !(plugin.getConfiguration() instanceof Xpp3Dom)) continue;
            Xpp3Dom node = ((Xpp3Dom)plugin.getConfiguration()).getChild("release");
            if (node != null && node.getValue() != null && !node.getValue().contains("${")) release = node.getValue();
        }
        return release.trim();
    }
    @Override public synchronized void onEvent(Object value) throws Exception {
        if (!(value instanceof ExecutionEvent)) return;
        ExecutionEvent event = (ExecutionEvent)value;
        MavenSession session = event.getSession();
        if (event.getType() == ExecutionEvent.Type.ProjectSucceeded) {
            MavenProject project = event.getProject();
            if (!"pom".equals(project.getPackaging())) {
                runtime.put(name(project), new ArrayList<>(project.getRuntimeClasspathElements()));
                compile.put(name(project), new ArrayList<>(project.getCompileClasspathElements()));
                test.put(name(project), new ArrayList<>(project.getTestClasspathElements()));
                classpath.addAll(test.get(name(project)));
                classpath.addAll(compile.get(name(project)));
            }
            return;
        }
        if (event.getType() != ExecutionEvent.Type.SessionEnded || session.getResult().hasExceptions()) return;
        String destination = session.getUserProperties().getProperty("impulse.model");
        if (destination == null) return;
        Path root = Paths.get(session.getExecutionRootDirectory()).toAbsolutePath().normalize();
        Set<String> reactor = new LinkedHashSet<>();
        for (MavenProject project : session.getProjects()) reactor.add(name(project));
        List<String> modules = new ArrayList<>();
        for (MavenProject project : session.getProjects()) {
            String id = name(project);
            String directory = relative(root, project.getBasedir().getAbsolutePath());
            if (directory == null || !runtime.containsKey(id)) continue;
            Set<String> links = new LinkedHashSet<>();
            for (Dependency dependency : project.getDependencies()) {
                String coordinate = dependency.getGroupId() + ":" + dependency.getArtifactId();
                if (reactor.contains(coordinate)) links.add(coordinate);
            }
            modules.add("{\"name\":" + json(id) + ",\"dir\":" + json(directory) +
                ",\"roots\":" + json(roots(root, project, false)) + ",\"tests\":" + json(roots(root, project, true)) +
                ",\"links\":" + json(links) + ",\"entry\":" + json(mainClass(project)) +
                ",\"compile\":" + json(compile.get(id)) + ",\"test\":" + json(test.get(id)) + ",\"release\":" + json(release(project)) +
                ",\"runtime\":" + json(runtime.get(id)) + ",\"output\":" + json(project.getBuild().getOutputDirectory()) +
                ",\"testOutput\":" + json(project.getBuild().getTestOutputDirectory()) + "}");
        }
        String result = "{\"modules\":[" + String.join(",", modules) + "],\"classpath\":" + json(classpath) + "}";
        Files.write(Paths.get(destination), result.getBytes(StandardCharsets.UTF_8), StandardOpenOption.CREATE_NEW);
    }
}
