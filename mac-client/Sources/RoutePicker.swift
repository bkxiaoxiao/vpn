import SwiftUI

struct RouteMenuItem: Identifiable {
    let id: String
    let title: String
}

// A text-only menu keeps AppKit's normal row height. SwiftUI image frames do
// not constrain the underlying NSMenuItem image's intrinsic point size.
struct RoutePicker: View {
    let items: [RouteMenuItem]
    @Binding var selection: String
    var body: some View {
        Picker("选择线路", selection: $selection) {
            Text("请选择线路…").tag("")
            ForEach(items) { Text($0.title).tag($0.id) }
        }
        .controlSize(.small)
        .font(.system(size: 12))
        .accessibilityIdentifier("route-picker")
    }
}
