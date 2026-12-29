package relay

fun main() {
    val speeds = listOf(4.0, 8.0, 12.0)
    val solenoid = Relay(0.95)
    val outgoing = speeds.map { solenoid.transfer(it) }
    println(outgoing.joinToString(" → "))
}
