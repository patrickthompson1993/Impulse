package dev.example;
public class App {
    public static void main(String[] args) {
        System.out.println(Core.greet(args.length == 0 ? "Cradle" : args[0]));
    }
}
