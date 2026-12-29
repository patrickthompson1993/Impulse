package dev.example;
import org.apache.commons.lang3.StringUtils;
public class Core {
    public static String greet(String name) {
        String result = StringUtils.upperCase(name);
        return "Welcome, " + result;
    }
}
