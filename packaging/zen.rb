# daniguardiola/homebrew-tap: Formula/zen.rb. Deprecated: zen is now one app, installed with the
# cask (packaging/zen-cask.rb). Frozen at the last release that shipped a tarball; it stays so
# that existing installs keep working and `brew upgrade` / `brew info` tell them where to go.
class Zen < Formula
  desc "Companion for zen.dio.la: a quiet conversation with a Madhyamaka monk"
  homepage "https://zen.dio.la"
  url "https://github.com/DaniGuardiola/zen.dio.la/releases/download/v0.4.1/zen-0.4.1-darwin-arm64.tar.gz"
  sha256 "853d4b023f9869b781f7d99ba4c24488dcfc7469852e968573b1f69aab874b47"
  license "MIT"

  deprecate! date: "2026-11-29", because: "is now the zen menu bar app, a cask",
             replacement_cask: "daniguardiola/tap/zen-dio-la"

  depends_on arch: :arm64
  depends_on :macos
  depends_on "uv" # builds the local voice environment on first use

  def install
    libexec.install "zen-companion", "web", "speech"
    (bin/"zen").write <<~SH
      #!/bin/sh
      export ZEN_WEB_DIR="#{libexec}/web"
      export ZEN_SPEECH_DIR="#{libexec}/speech"
      exec "#{libexec}/zen-companion" "$@"
    SH
  end

  service do
    run [opt_bin/"zen"]
    keep_alive true
    environment_variables PATH: "#{HOMEBREW_PREFIX}/bin:/usr/bin:/bin:#{Dir.home}/.local/bin"
    log_path var/"log/zen.log"
    error_log_path var/"log/zen.log"
  end

  def caveats
    <<~EOS
      zen is now a menu bar app that shows what it's doing and tells you when it can update.
      Move to it (your sittings stay in ~/Library/Application Support/zen):
        brew services stop daniguardiola/tap/zen
        brew uninstall daniguardiola/tap/zen
        brew install --cask daniguardiola/tap/zen-dio-la

      Until then: start the companion, then open https://zen.dio.la
        brew services start daniguardiola/tap/zen

      The monk speaks through Claude Code: install it and sign in first.
      Voice models (~5 GB) download the first time you turn voice on.
    EOS
  end

  test do
    port = free_port
    pid = spawn({ "ZEN_PORT" => port.to_s, "ZEN_DATA_DIR" => testpath.to_s }, bin/"zen")
    sleep 2
    assert_match "\"app\":\"zen\"", shell_output("curl -s http://127.0.0.1:#{port}/health")
  ensure
    Process.kill("TERM", pid)
  end
end
