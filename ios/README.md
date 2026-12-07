# Burt for iPhone

The Xcode project wraps Burt's responsive workspace in a native iPhone app. It keeps the server selection locally and uses the configured server's normal sign-in. The workspace stays on the configured HTTPS origin, and external links open outside the app.

## Local installation

Open `Burt.xcodeproj` in Xcode, choose your team under **Signing & Capabilities**, pair the iPhone and select it as the run destination. Xcode can install the development build directly. The iPhone needs Developer Mode enabled. The project targets iOS 16 or later.

The app needs the HTTPS address of a Burt server reachable from the iPhone. The Mac desktop app's loopback address is local to the Mac. Use the workspace's existing HTTPS deployment if it is available.

## Validation

Run the server URL and credential-origin checks from the repository root with `swiftc ios/Burt/BurtServer.swift ios/Tests/main.swift -o /tmp/burt-ios-check && /tmp/burt-ios-check`. An iOS SDK build, signing and device launch are separate from these checks.
