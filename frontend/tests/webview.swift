// Run a fixture with a nonpersistent WKWebView. No app data or Wails bridge.
import Cocoa
import WebKit

final class ResultHandler: NSObject, WKScriptMessageHandler {
    func userContentController(_ controller: WKUserContentController, didReceive message: WKScriptMessage) {
        print(message.body)
        exit(message.body as? String == "OK" ? 0 : 1)
    }
}

let app = NSApplication.shared
app.setActivationPolicy(.prohibited)
let config = WKWebViewConfiguration()
config.websiteDataStore = .nonPersistent()
config.userContentController.add(ResultHandler(), name: "done")
let web = WKWebView(frame: NSRect(x: 0, y: 0, width: 1190, height: 760), configuration: config)
web.appearance = NSAppearance(named: CommandLine.arguments.last == "dark" ? .darkAqua : .aqua)
let window = NSWindow(contentRect: web.frame, styleMask: [.borderless], backing: .buffered, defer: false)
window.alphaValue = 0
window.contentView = web
window.orderFrontRegardless()
let html = String(decoding: FileHandle.standardInput.readDataToEndOfFile(), as: UTF8.self)
web.loadHTMLString(html, baseURL: URL(string: "https://fixture.invalid/"))
DispatchQueue.main.asyncAfter(deadline: .now() + 15) {
    print("WebView fixture timed out")
    exit(2)
}
app.run()
