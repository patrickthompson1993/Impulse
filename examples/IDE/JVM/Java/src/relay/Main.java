package relay;

public class Main {
    public static void main(String[] args) {
        double incoming = args.length == 0 ? 12.0 : Double.parseDouble(args[0]);
        double outgoing = Momentum.transfer(incoming, 0.95);
        System.out.printf("Outgoing speed: %.2f m/s%n", outgoing);
    }
}
