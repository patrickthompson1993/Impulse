plugins {
    application
}

application {
    mainClass.set("relay.Main")
}

// A dependency-free test runner keeps this example usable offline.
val collisions by tasks.registering(JavaExec::class) {
    group = "verification"
    description = "Check momentum transfer with assertions enabled"
    classpath = sourceSets["test"].runtimeClasspath
    mainClass.set("relay.MomentumTest")
    enableAssertions = true
}

tasks.test {
    dependsOn(collisions)
}
