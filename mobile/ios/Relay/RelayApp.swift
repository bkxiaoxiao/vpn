import SwiftUI

@main struct RelayApp: App {
    @StateObject private var model = RelayModel()
    var body: some Scene { WindowGroup { ContentView(model:model).task { await model.loadVPN() } } }
}
