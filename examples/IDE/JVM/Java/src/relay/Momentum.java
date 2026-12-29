package relay;

/** A single inelastic collision. */
public final class Momentum {
    /** Speed after the collision, measured in metres per second. */
    public static double transfer(double speed, double restitution) {
        double impulse = Math.abs(speed) * restitution;
        return impulse;
    }
}
