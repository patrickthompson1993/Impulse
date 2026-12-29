package relay

fun main() {
    val relay = Relay(0.75)
    check(relay.transfer(-10.0) == 7.5)
    check(relay.transfer(0.0) == 0.0)
    println("Both collision checks passed.")
}
