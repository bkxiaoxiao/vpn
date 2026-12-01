import AppKit
import Foundation
// Original Relay vector mark, rendered as a build asset.
let size=1024
let image=NSBitmapImageRep(bitmapDataPlanes:nil,pixelsWide:size,pixelsHigh:size,bitsPerSample:8,samplesPerPixel:3,hasAlpha:false,isPlanar:false,colorSpaceName:.deviceRGB,bytesPerRow:0,bitsPerPixel:0)!
NSGraphicsContext.saveGraphicsState();NSGraphicsContext.current=NSGraphicsContext(bitmapImageRep:image)
NSColor(calibratedRed:32/255,green:116/255,blue:88/255,alpha:1).setFill();NSBezierPath(rect:NSRect(x:0,y:0,width:size,height:size)).fill()
NSColor.white.setStroke();let arrow=NSBezierPath();arrow.lineWidth=72;arrow.lineCapStyle = .round;arrow.lineJoinStyle = .round
arrow.move(to:NSPoint(x:300,y:300));arrow.line(to:NSPoint(x:724,y:724));arrow.move(to:NSPoint(x:380,y:724));arrow.line(to:NSPoint(x:724,y:724));arrow.line(to:NSPoint(x:724,y:380));arrow.stroke();NSGraphicsContext.restoreGraphicsState()
let root=URL(fileURLWithPath:CommandLine.arguments[1],isDirectory:true);try FileManager.default.createDirectory(at:root,withIntermediateDirectories:true)
try image.representation(using:.png,properties:[:])!.write(to:root.appendingPathComponent("AppIcon.png"))
let metadata:[String:Any] = ["images":[["filename":"AppIcon.png","idiom":"universal","platform":"ios","size":"1024x1024"]],"info":["author":"xcode","version":1]]
try JSONSerialization.data(withJSONObject:metadata,options:.prettyPrinted).write(to:root.appendingPathComponent("Contents.json"))
