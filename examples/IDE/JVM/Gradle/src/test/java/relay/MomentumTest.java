package relay;

public class MomentumTest {
    public static void main(String[] args) {
        assert Momentum.transfer(-10, 0.75) == 7.5 : "direction";
        assert Momentum.transfer(0, 0.75) == 0 : "rest";
        System.out.println("Both collision checks passed.");
    }
}
