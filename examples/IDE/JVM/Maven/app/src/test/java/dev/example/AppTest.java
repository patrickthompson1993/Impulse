package dev.example;
import org.junit.jupiter.api.Test;
import static org.junit.jupiter.api.Assertions.assertEquals;
class AppTest {
    @Test void greets() { assertEquals("Welcome, IMPULSE", Core.greet("Impulse")); }
}
