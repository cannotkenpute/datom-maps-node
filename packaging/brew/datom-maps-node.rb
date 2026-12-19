class DatomMapsNode < Formula
  desc "Outbound-only node for the datom.maps network"
  homepage "https://map.datom.world"
  url "https://map.datom.world/brew/datom-maps-node-0.7.1.tar.gz"
  sha256 "08fb30360ebbe23b48d5840463eded02a07025e67c3aa49d8d5a431efef58a20"
  license "Unlicense"

  depends_on "node"

  def install
    libexec.install "datom-maps-node.mjs", "dht.mjs", "onboarding.mjs",
                    "replica.mjs", "datom-sync.mjs", "README.md", "CHANGELOG.md", "LICENSE",
                    "vendor"
    # the node resolves its sibling .mjs files + vendor/ relative to the real
    # path of the script, so the wrapper just execs it
    (bin/"datom-maps-node").write <<~EOS
      #!/bin/sh
      exec node "#{opt_libexec}/datom-maps-node.mjs" "$@"
    EOS
    (bin/"datom-maps").write <<~EOS
      #!/bin/sh
      exec node "#{opt_libexec}/datom-maps-node.mjs" "$@"
    EOS
    chmod 0755, bin/"datom-maps-node", bin/"datom-maps"
  end

  test do
    assert_match "datom-maps-node v", shell_output("#{bin}/datom-maps-node version")
  end
end
