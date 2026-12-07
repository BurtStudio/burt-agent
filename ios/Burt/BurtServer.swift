import Foundation

struct BurtServer: Equatable {
    let url: URL

    init?(_ address: String) {
        let value = address.trimmingCharacters(in: .whitespacesAndNewlines)
        guard !value.isEmpty, var parts = URLComponents(string: value.contains("://") ? value : "https://" + value),
              parts.scheme?.lowercased() == "https", let host = parts.host?.lowercased(), !host.isEmpty,
              host != "localhost", !host.hasPrefix("127."), host != "[::1]", host != "::1",
              parts.user == nil, parts.password == nil, parts.query == nil, parts.fragment == nil,
              parts.path.isEmpty || parts.path == "/",
              parts.port.map({ 1...65535 ~= $0 }) ?? true else { return nil }
        parts.scheme = "https"
        parts.host = host
        parts.path = "/"
        guard let url = parts.url else { return nil }
        self.url = url
    }

    func contains(_ candidate: URL) -> Bool {
        candidate.scheme?.lowercased() == "https" && candidate.host?.caseInsensitiveCompare(url.host ?? "") == .orderedSame
            && (candidate.port ?? 443) == (url.port ?? 443) && candidate.user == nil && candidate.password == nil
    }

    func acceptsCredentials(protocol scheme: String?, host: String, port: Int) -> Bool {
        scheme?.lowercased() == "https" && host.caseInsensitiveCompare(url.host ?? "") == .orderedSame
            && port == (url.port ?? 443)
    }
}
