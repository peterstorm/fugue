{
  description = "Fugue development environment";

  inputs = {
    nixpkgs.url = "github:NixOS/nixpkgs/nixpkgs-unstable";
    flake-utils.url = "github:numtide/flake-utils";
  };

  outputs = { self, nixpkgs, flake-utils }:
    flake-utils.lib.eachDefaultSystem (system:
      let
        pkgs = nixpkgs.legacyPackages.${system};
        # Bun pinned to the exact patch CI (.github/workflows/verify.yml) and
        # packages/host/Dockerfile use, so `bun run verify`'s prerequisite
        # check passes locally. Bump all three together.
        bunVersion = "1.4.4";
        bunHashes = {
          "aarch64-darwin" = { asset = "darwin-aarch64"; hash = "sha256-wkDX8My5DCY6hJ/NsJt+5iYw2SE0jtaq/ahrnVd7xRA="; };
          "x86_64-darwin" = { asset = "darwin-x64"; hash = "sha256-UKNJH3Orwv6BZzFxqFdi07wswWgMzsrdmD3pmt93l34="; };
          "aarch64-linux" = { asset = "linux-aarch64"; hash = "sha256-uqa7NvUdblhWHgK76oJQOKnfRU9nPW13bou/hvjHhQ4="; };
          "x86_64-linux" = { asset = "linux-x64"; hash = "sha256-v4zL+ysLgBWeD5ptFcVTF63YB3U028YTCj7bUvzLOVw="; };
        };
        bun = pkgs.bun.overrideAttrs (_: {
          version = bunVersion;
          src = pkgs.fetchurl {
            url = "https://github.com/oven-sh/bun/releases/download/bun-v${bunVersion}/bun-${bunHashes.${system}.asset}.zip";
            hash = bunHashes.${system}.hash;
          };
        });
      in {
        devShells.default = pkgs.mkShell {
          packages = [
            bun
            # Node 24 bundles npm >= 11.5.1, required for the release workflow's
            # OIDC trusted publishing (`npm publish`); bun handles everything else.
            pkgs.nodejs_24
            pkgs.redis
            # hitl:smoke mints a throwaway certificate for its local review-card receiver.
            pkgs.openssl
            # observability:smoke queries Application Insights as your `az login`;
            # also the CLI for finding the Foundry resources and their settings.
            pkgs.azure-cli
          ];
        };
      });
}
