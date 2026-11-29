# daniguardiola/homebrew-tap: Casks/zen-dio-la.rb (scripts/publish.sh keeps version and sha256 current).
# The token follows the tap (extend-computer, igor-computer) and can't be "zen": Homebrew's own
# cask "zen" is Zen Browser, and casks share one Caskroom by token.
cask "zen-dio-la" do
  version "0.5.2"
  sha256 "65bd4edee84c431c56a3a13a9573d711033535e6fc1ce73ea3dee0b76478d2f6"

  url "https://github.com/DaniGuardiola/zen.dio.la/releases/download/v#{version}/zen.dmg"
  name "zen"
  desc "Quiet conversations with an old Zen monk, by voice or text"
  homepage "https://zen.dio.la/"

  livecheck do
    url :url
    strategy :github_latest
  end

  # zen updates itself (the room offers it on the way in), so `brew upgrade` leaves it be.
  auto_updates true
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
end
