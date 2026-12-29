import Cocoa

// Render a separate vector mark at every AppKit icon size. The lifted relay
// and subtle light trail echo the five connections in the editor's header.
private func paint(_ pixels: Int) -> Data {
    let bitmap = NSBitmapImageRep(bitmapDataPlanes: nil, pixelsWide: pixels, pixelsHigh: pixels,
                                  bitsPerSample: 8, samplesPerPixel: 4, hasAlpha: true, isPlanar: false,
                                  colorSpaceName: .deviceRGB, bytesPerRow: 0, bitsPerPixel: 0)!
    NSGraphicsContext.saveGraphicsState()
    NSGraphicsContext.current = NSGraphicsContext(bitmapImageRep: bitmap)
    defer { NSGraphicsContext.restoreGraphicsState() }
    let scale = CGFloat(pixels) / 1024
    var matrix = AffineTransform()
    matrix.scale(scale)
    (matrix as NSAffineTransform).concat()
    func color(_ rgb: UInt32, _ alpha: CGFloat = 1) -> NSColor {
        NSColor(srgbRed: CGFloat((rgb >> 16) & 255) / 255, green: CGFloat((rgb >> 8) & 255) / 255,
                blue: CGFloat(rgb & 255) / 255, alpha: alpha)
    }
    func shadow(_ path: NSBezierPath, _ tint: NSColor, _ amount: CGFloat, _ drop: CGFloat = 0) {
        NSGraphicsContext.saveGraphicsState()
        let glow = NSShadow()
        glow.shadowBlurRadius = amount * scale
        glow.shadowColor = tint
        glow.shadowOffset = NSSize(width: 0, height: drop * scale)
        glow.set(); tint.setFill(); path.fill()
        NSGraphicsContext.restoreGraphicsState()
    }
    let base = NSBezierPath(roundedRect: NSRect(x: 100, y: 108, width: 824, height: 824), xRadius: 186, yRadius: 186)
    shadow(base, color(0x01040d, 0.53), 22, -14)
    NSGradient(colors: [color(0x223451), color(0x111726), color(0x090c18)])!.draw(in: base, angle: -67)
    base.lineWidth = 4; color(0xa9d6f4, 0.32).setStroke(); base.stroke()
    base.addClip()
    let small = pixels <= 32
    let trail = NSBezierPath()
    trail.appendArc(withCenter: NSPoint(x: 608, y: 763), radius: 383, startAngle: -90, endAngle: -60)
    color(0x85ffe4, 0.55).setStroke(); trail.lineWidth = small ? 12 : 6; trail.stroke()
    let cords = NSBezierPath()
    cords.move(to: NSPoint(x: 226, y: 763)); cords.line(to: NSPoint(x: 675, y: 763))
    var centers = [NSPoint]()
    for index in 0..<5 {
        let x = CGFloat(244 + index * 91)
        let point = index == 4 ? NSPoint(x: 800, y: 431) : NSPoint(x: x, y: 380)
        centers.append(point)
        cords.move(to: NSPoint(x: x, y: 763)); cords.line(to: point)
    }
    cords.lineWidth = small ? 34 : 18; cords.lineCapStyle = .round
    color(0xc5f4ff).setStroke(); cords.stroke()
    let hues: [UInt32] = [0x7f8fff, 0x74acff, 0x50ccff, 0x58e0ed, 0x69ffd0]
    for (index, center) in centers.enumerated() {
        let radius: CGFloat = index == 4 ? 69 : 45.5
        let shape = NSBezierPath(ovalIn: NSRect(x: center.x - radius, y: center.y - radius, width: radius*2, height: radius*2))
        let tint = color(hues[index])
        shadow(shape, tint, index == 4 ? 48 : 32)
        if !small {
            let gradient = NSGradient(colors: [color(0xeaffff), tint, color(index == 4 ? 0x196f68 : 0x224c85), tint])!
            gradient.draw(in: shape, relativeCenterPosition: NSPoint(x: -0.30, y: 0.35))
            color(0xeaffff, 0.83).setStroke(); shape.lineWidth = 2.5; shape.stroke()
        }
    }
    return bitmap.representation(using: .png, properties: [:])!
}
let folder = URL(fileURLWithPath: CommandLine.arguments[1], isDirectory: true)
for size in [16, 32, 128, 256, 512] {
    for ratio in [1, 2] {
        let file = "icon_\(size)x\(size)" + (ratio == 2 ? "@2x" : "") + ".png"
        try paint(size * ratio).write(to: folder.appendingPathComponent(file))
    }
}
