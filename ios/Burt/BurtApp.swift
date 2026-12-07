import SwiftUI
import WebKit

@main
struct BurtApp: App {
    var body: some Scene { WindowGroup { BurtHome() } }
}

struct BurtHome: View {
    @AppStorage("burt.server") private var savedServer = ""
    @State private var address = ""
    @State private var server: BurtServer?
    @State private var editing = false
    @StateObject private var browser = BurtBrowser()

    var body: some View {
        NavigationStack {
            Group {
                if let server, !editing {
                    BurtWebSurface(browser: browser)
                    .id(ObjectIdentifier(browser.webView))
                    .overlay(alignment: .top) {
                        if let error = browser.error {
                            HStack {
                                Text(LocalizedStringKey(error)).font(.callout)
                                Spacer()
                                Button("Retry") { browser.open(server) }
                            }.padding(12).background(.regularMaterial)
                        } else if browser.loading {
                            VStack(spacing: 8) {
                                ProgressView("Connecting to Burt")
                                Text(server.url.host ?? "").font(.footnote).foregroundStyle(.secondary)
                            }
                            .padding(16)
                            .frame(maxWidth: .infinity)
                            .background(.regularMaterial)
                        }
                    }
                    .navigationTitle("Burt")
                    .navigationBarTitleDisplayMode(.inline)
                    .toolbar {
                        ToolbarItem(placement: .navigationBarLeading) {
                            Button { browser.goBack() } label: { Image(systemName: "chevron.left") }
                                .accessibilityLabel("Go back").disabled(!browser.canGoBack)
                        }
                        ToolbarItem(placement: .navigationBarTrailing) {
                            Menu {
                                Button { browser.reload(server) } label: { Label("Reload", systemImage: "arrow.clockwise") }
                                Button { address = savedServer; editing = true } label: { Label("Change server", systemImage: "link") }
                            } label: { Image(systemName: "ellipsis.circle").accessibilityLabel("Burt connection") }
                        }
                    }
                } else {
                    Form {
                        Section {
                            VStack(alignment: .leading, spacing: 12) {
                                Image("BurtMark").resizable().scaledToFit().frame(width: 56, height: 56).accessibilityHidden(true)
                                Text("Connect to Burt").font(.title2.weight(.semibold))
                                Text("Enter the HTTPS address of your Burt server.").foregroundStyle(.secondary)
                            }.padding(.vertical, 8)
                        }
                        Section("Server address") {
                            TextField("https://burt.example.com", text: $address)
                                .accessibilityLabel("Server address")
                                .keyboardType(.URL).textInputAutocapitalization(.never).autocorrectionDisabled()
                                .submitLabel(.go).onSubmit(connect)
                            if !address.isEmpty, BurtServer(address) == nil {
                                Text("Enter an HTTPS server address reachable from this iPhone.").font(.footnote).foregroundStyle(.secondary)
                            }
                        }
                        Button("Connect", action: connect).disabled(BurtServer(address) == nil)
                        if server != nil { Button("Cancel") { editing = false } }
                    }.navigationTitle("Burt")
                }
            }
        }
        .sheet(item: Binding(get: { browser.loginPrompt }, set: { if $0 == nil { browser.cancelLogin() } })) { prompt in
            BurtSignIn(prompt: prompt, submit: browser.signIn, cancel: browser.cancelLogin)
        }
        .onAppear {
            if server == nil, let previous = BurtServer(savedServer) {
                address = savedServer
                server = previous
                browser.open(previous)
            }
        }
    }

    private func connect() {
        guard let candidate = BurtServer(address) else { return }
        savedServer = candidate.url.absoluteString
        server = candidate
        editing = false
        browser.open(candidate)
    }
}

private struct BurtSignIn: View {
    let prompt: BurtBrowser.LoginPrompt
    let submit: (String, String) -> Void
    let cancel: () -> Void
    @State private var username = ""
    @State private var password = ""

    var body: some View {
        NavigationStack {
            Form {
                Section {
                    Text(prompt.host).foregroundStyle(.secondary)
                    if prompt.previousFailure {
                        Text("The username or password was rejected.").foregroundStyle(.secondary)
                    }
                    TextField("Username", text: $username)
                        .textContentType(.username)
                        .textInputAutocapitalization(.never)
                        .autocorrectionDisabled()
                    SecureField("Password", text: $password)
                        .textContentType(.password)
                        .onSubmit(signIn)
                }
                Button("Sign in", action: signIn).disabled(username.isEmpty || password.isEmpty)
            }
            .navigationTitle("Sign in to Burt")
            .navigationBarTitleDisplayMode(.inline)
            .toolbar { ToolbarItem(placement: .cancellationAction) { Button("Cancel", action: cancel) } }
        }
    }

    private func signIn() {
        guard !username.isEmpty, !password.isEmpty else { return }
        submit(username, password)
        password = ""
    }
}

private struct BurtWebSurface: UIViewRepresentable {
    let browser: BurtBrowser

    func makeUIView(context: Context) -> WKWebView { browser.webView }
    func updateUIView(_ view: WKWebView, context: Context) {}
}

@MainActor
final class BurtBrowser: NSObject, ObservableObject, WKNavigationDelegate, WKUIDelegate {
    struct LoginPrompt: Identifiable {
        let id = UUID()
        let host: String
        let previousFailure: Bool
    }

    @Published private(set) var loading = false
    @Published private(set) var canGoBack = false
    @Published private(set) var error: String?
    @Published private(set) var loginPrompt: LoginPrompt?

    private var server: BurtServer?
    private var timeout: Task<Void, Never>?
    private var respondToLogin: (@MainActor (URLSession.AuthChallengeDisposition, URLCredential?) -> Void)?
    private(set) var webView: WKWebView

    override init() {
        let configuration = WKWebViewConfiguration()
        configuration.websiteDataStore = .default()
        webView = WKWebView(frame: .zero, configuration: configuration)
        super.init()
        webView.navigationDelegate = self
        webView.uiDelegate = self
        webView.allowsBackForwardNavigationGestures = true
    }

    func open(_ next: BurtServer) {
        finishLogin(.cancelAuthenticationChallenge, nil)
        webView.stopLoading()
        if let previous = server, previous != next {
            let view = WKWebView(frame: .zero, configuration: webView.configuration.copy() as? WKWebViewConfiguration ?? WKWebViewConfiguration())
            view.navigationDelegate = self
            view.uiDelegate = self
            view.allowsBackForwardNavigationGestures = true
            webView = view
        }
        server = next
        canGoBack = false
        beginLoading()
        webView.load(URLRequest(url: next.url))
    }

    func goBack() { webView.goBack() }

    func reload(_ target: BurtServer) {
        if webView.url != nil && error == nil {
            beginLoading()
            webView.reload()
        } else {
            open(target)
        }
    }

    func webView(_ view: WKWebView, didStartProvisionalNavigation navigation: WKNavigation!) {
        guard view === webView else { return }
        beginLoading()
    }

    func webView(_ view: WKWebView, didFinish navigation: WKNavigation!) {
        guard view === webView else { return }
        finishLoading()
        canGoBack = view.canGoBack
    }

    func webView(_ view: WKWebView, didFail navigation: WKNavigation!, withError failure: Error) { fail(view, failure) }
    func webView(_ view: WKWebView, didFailProvisionalNavigation navigation: WKNavigation!, withError failure: Error) { fail(view, failure) }

    private func fail(_ view: WKWebView, _ failure: Error) {
        guard view === webView else { return }
        let failure = failure as NSError
        if failure.domain == NSURLErrorDomain && failure.code == NSURLErrorCancelled {
            if loginPrompt == nil && !webView.isLoading { finishLoading() }
            return
        }
        finishLoading()
        canGoBack = view.canGoBack
        if failure.domain == NSURLErrorDomain {
            switch URLError.Code(rawValue: failure.code) {
            case .secureConnectionFailed, .serverCertificateHasBadDate, .serverCertificateUntrusted, .serverCertificateHasUnknownRoot, .serverCertificateNotYetValid:
                error = "The iPhone could not verify the Burt server’s HTTPS certificate."
            case .timedOut, .cannotFindHost, .dnsLookupFailed, .cannotConnectToHost, .networkConnectionLost, .notConnectedToInternet:
                error = connectionError
            default:
                error = "Could not load Burt. Check the server address and your connection."
            }
        } else {
            error = "Could not load Burt. Check the server address and your connection."
        }
    }

    private var connectionError: String {
        if server?.url.host?.hasSuffix(".ts.net") == true {
            return "Could not reach Burt. Check that the iPhone and Mac are connected to the same Tailscale network."
        }
        return "Could not reach Burt. Check the address and your network connection."
    }

    private func beginLoading() {
        timeout?.cancel()
        error = nil
        loading = true
        timeout = Task { [weak self] in
            try? await Task.sleep(for: .seconds(15))
            guard !Task.isCancelled, let self, self.loading else { return }
            self.finishLoading()
            self.error = self.connectionError
            self.webView.stopLoading()
        }
    }

    private func finishLoading() {
        timeout?.cancel()
        timeout = nil
        loading = false
    }

    func signIn(_ username: String, _ password: String) {
        guard respondToLogin != nil else { return }
        beginLoading()
        finishLogin(.useCredential, URLCredential(user: username, password: password, persistence: .forSession))
    }

    func cancelLogin() {
        guard respondToLogin != nil else { return }
        finishLoading()
        error = "Sign-in was cancelled. Tap Retry to sign in."
        finishLogin(.cancelAuthenticationChallenge, nil)
    }

    private func finishLogin(_ disposition: URLSession.AuthChallengeDisposition, _ credential: URLCredential?) {
        let respond = respondToLogin
        respondToLogin = nil
        loginPrompt = nil
        respond?(disposition, credential)
    }

    func webView(_ view: WKWebView, decidePolicyFor action: WKNavigationAction, decisionHandler: @escaping (WKNavigationActionPolicy) -> Void) {
        guard view === webView, let url = action.request.url, let server else { decisionHandler(.cancel); return }
        if server.contains(url) || (action.targetFrame?.isMainFrame == false && url.absoluteString == "about:blank") {
            decisionHandler(.allow)
        } else {
            decisionHandler(.cancel)
            if action.navigationType == .linkActivated, ["https", "http"].contains(url.scheme ?? ""), url.user == nil, url.password == nil {
                UIApplication.shared.open(url)
            } else if action.targetFrame?.isMainFrame == true {
                finishLoading()
                error = "This Burt server redirected to a different address. Check the configured HTTPS address."
            }
        }
    }

    func webView(_ view: WKWebView, decidePolicyFor response: WKNavigationResponse, decisionHandler: @escaping (WKNavigationResponsePolicy) -> Void) {
        guard view === webView else { decisionHandler(.cancel); return }
        if response.isForMainFrame, let http = response.response as? HTTPURLResponse, http.statusCode >= 400 {
            finishLoading()
            error = http.statusCode == 401 ? "Burt requires a username and password. Tap Retry to sign in." : "The Burt server returned an error. Tap Retry to reconnect."
            decisionHandler(.cancel)
        } else {
            decisionHandler(.allow)
        }
    }

    func webView(_ view: WKWebView, createWebViewWith configuration: WKWebViewConfiguration, for action: WKNavigationAction, windowFeatures: WKWindowFeatures) -> WKWebView? {
        if let url = action.request.url, server?.contains(url) == true { view.load(action.request) }
        return nil
    }

    func webViewWebContentProcessDidTerminate(_ view: WKWebView) {
        guard view === webView else { return }
        finishLoading()
        error = "The Burt page closed unexpectedly. Tap Retry to reopen it."
    }

    func webView(_ view: WKWebView, didReceive challenge: URLAuthenticationChallenge, completionHandler: @escaping (URLSession.AuthChallengeDisposition, URLCredential?) -> Void) {
        let space = challenge.protectionSpace
        guard space.authenticationMethod == NSURLAuthenticationMethodHTTPBasic else {
            completionHandler(.performDefaultHandling, nil)
            return
        }
        guard view === webView, !space.isProxy(),
              server?.acceptsCredentials(protocol: space.protocol, host: space.host, port: space.port) == true else {
            completionHandler(.cancelAuthenticationChallenge, nil)
            return
        }
        finishLogin(.cancelAuthenticationChallenge, nil)
        finishLoading()
        respondToLogin = completionHandler
        loginPrompt = LoginPrompt(host: space.host, previousFailure: challenge.previousFailureCount > 0)
    }
}
