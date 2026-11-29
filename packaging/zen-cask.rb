# daniguardiola/homebrew-tap: Casks/zen-dio-la.rb (scripts/publish.sh keeps version and sha256 current).
# The token follows the tap (extend-computer, igor-computer) and can't be "zen": Homebrew's own
# cask "zen" is Zen Browser, and casks share one Caskroom by token.
cask "zen-dio-la" do
  version "0.5.1"
  sha256 "6a09574087d13bb853c205e6096cf935ab4280a701020a3cae5ce68a882623aa"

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
