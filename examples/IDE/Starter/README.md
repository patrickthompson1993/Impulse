# Pendulum

Run motion.main to measure the impulse transferred by two identical relays.

- Change the value of rebound in lib/Steel.cradle and look at Tests.
- Command-click transfer in Motion.cradle to open its definition.
- Set a breakpoint beside the line that calls steel.transfer, then click Debug.
- Open the REPL and try motion.impulse(3, 1).
- Press Command + Shift + P to find all commands.

Changes stay in your own local workspace. Export a ZIP or save to a new
project folder to use the same source in a terminal.

    cradle test cradle.json
    cradle run cradle.json motion.main
