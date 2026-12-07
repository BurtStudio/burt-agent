import Foundation

func expect(_ condition: @autoclosure () -> Bool) {
    guard condition() else { fatalError("BurtServer validation failed") }
}

let server = BurtServer("  burt.example.com:8443  ")!
expect(server.url.absoluteString == "https://burt.example.com:8443/")
expect(server.contains(URL(string: "https://burt.example.com:8443/projects/current/#workspace")!))
expect(!server.contains(URL(string: "https://burt.example.com/projects/current/")!))
expect(!server.contains(URL(string: "https://burt.example.com.evil.invalid:8443/")!))
expect(!server.contains(URL(string: "http://burt.example.com:8443/")!))
expect(server.acceptsCredentials(protocol: "https", host: "burt.example.com", port: 8443))
expect(!server.acceptsCredentials(protocol: "http", host: "burt.example.com", port: 8443))
expect(!server.acceptsCredentials(protocol: "https", host: "other.example.com", port: 8443))
for value in ["", "http://burt.example.com", "https://localhost", "https://127.0.0.1", "https://[::1]", "https://fixture:fixture@example.invalid", "https://burt.example.com/subpath", "https://burt.example.com/?access=example"] {
    expect(BurtServer(value) == nil)
}
print("Burt iOS server URL and credential origin checks passed")
