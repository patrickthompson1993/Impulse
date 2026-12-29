package relay

import kotlin.math.abs

/** Keeps the collision model separate from its display. */
data class Relay(val restitution: Double) {
    fun transfer(speed: Double): Double {
        val impulse = abs(speed) * restitution
        return impulse
    }
}
