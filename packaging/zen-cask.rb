# daniguardiola/homebrew-tap: Casks/zen-dio-la.rb (scripts/publish.sh keeps version and sha256 current).
# The token follows the tap (extend-computer, igor-computer) and can't be "zen": Homebrew's own
# cask "zen" is Zen Browser, and casks share one Caskroom by token.
cask "zen-dio-la" do
  version "0.5.0"
  sha256 "305fb531c24e314ab6504ae4d5baaeb0fad847ce245dacebfb09b17b5d0ec84c"

  url "https://github.com/DaniGuardiola/zen.dio.la/releases/download/v#{version}/zen.dmg"
  name "zen"
  desc "Quiet conversations with an old Zen monk, by voice or text"
  homepage "https://zen.dio.la/"

  livecheck do
    url :url
    strategy :github_latest
  end

  depends_on arch: :arm64
  depends_on macos: :ventura # this form means Ventura or newer

  app "zen.dio.la.app"

  uninstall quit: "la.dio.zen"

  # Sittings and the voice's environment live here; zap removes them.
  zap trash: [
    "~/Library/Application Support/zen",
    "~/Library/Logs/zen",
    "~/Library/Preferences/la.dio.zen.plist",
  ]

  caveats <<~EOS
    zen lives in the menu bar; open it and it opens https://zen.dio.la
    The monk speaks through Claude Code: install it and sign in first.

    Coming from the old formula? Stop and remove it first:
      brew services stop daniguardiola/tap/zen && brew uninstall daniguardiola/tap/zen
  EOS
end
