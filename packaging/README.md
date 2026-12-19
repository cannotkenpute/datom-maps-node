# Packaging (apt + brew)

Two install channels for `datom-maps-node`, both served from
`https://map.datom.world`:

| channel | how | served at |
|---|---|---|
| apt (Debian/Ubuntu) | `apt install datom-maps-node` | `/apt` (flat signed repo) |
| brew (macOS/Linuxbrew) | `brew install cannotkenpute/tap/datom-maps-node` | `/brew` (tarball + formula), tap repo `cannotkenpute/homebrew-tap` |

## Layout

```
packaging/
  deb/build-deb.sh      # source tree -> datom-maps-node_<ver>_all.deb (dpkg-deb)
  apt/build-repo.sh     # .deb -> /var/www/datom-maps/apt (Packages, Release, InRelease, key)
  apt/install.sh        # served as /apt/install.sh: keyring + sources + apt install
  brew/datom-maps-node.rb  # Homebrew formula template (url/sha filled by release.sh)
  release.sh            # the whole release: deb + tarball + apt repo + tap + git tag
```

### apt repo

* Web root on sol: `/var/www/datom-maps/apt` (nginx `location /apt/` in the
  `map.datom.world` vhost, static alias).
* Signing key: ed25519, no expiry, uid `datom.maps apt archive <apt@datom.world>`,
  fingerprint `9E16 6309 D6E0 CF52 F5AB F657 E69A 59CB 6F96 38E3`.
  Private key lives only on sol in `/root/.datom-apt/gpg` (mode 700).
  The public key is published at `/apt/datom-maps.gpg` (ASCII-armored; users
  dearmor it into `/usr/share/keyrings/datom-maps.gpg`).
* Users add:
  `deb [signed-by=/usr/share/keyrings/datom-maps.gpg] https://map.datom.world/apt stable main`

### brew tap

* Tap repo: `github.com/cannotkenpute/homebrew-tap` →
  `Formula/datom-maps-node.rb`.
* The formula's `url` is the release tarball on
  `https://map.datom.world/brew/datom-maps-node-<ver>.tar.gz` (built with
  `git archive`), `sha256` checked.
* Install: `brew tap cannotkenpute/tap && brew install datom-maps-node`
  (or one line: `brew install cannotkenpute/tap/datom-maps-node`).

## Cutting a release

1. Bump `VERSION` in `datom-maps-node.mjs`, commit.
2. `packaging/release.sh` (needs ssh root@sol + `gh`); it builds + uploads the
   deb and tarball, rebuilds/signs the apt repo on sol, rewrites and pushes the
   formula to the tap, and tags `v<version>`.

For just the apt side by hand:

```bash
packaging/deb/build-deb.sh dist
scp dist/datom-maps-node_<ver>_all.deb sol:/root/
scp packaging/apt/build-repo.sh sol:/root/build-repo.sh
ssh sol 'GNUPGHOME=/root/.datom-apt/gpg /root/build-repo.sh /var/www/datom-maps/apt /root/datom-maps-node_<ver>_all.deb'
```
