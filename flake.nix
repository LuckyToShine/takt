{
  description = "Beat-grid & impact-frame auto-cutter and exFAT preflight CLI for HyperFrames";

  inputs.nixpkgs.url = "github:NixOS/nixpkgs/nixpkgs-unstable";

  outputs = { self, nixpkgs }:
    let
      inherit (nixpkgs) lib;
      systems = [ "x86_64-linux" "aarch64-linux" "x86_64-darwin" "aarch64-darwin" ];
    in
    {
      packages = lib.genAttrs systems (system:
        let
          pkgs = nixpkgs.legacyPackages.${system};
          python = pkgs.python3.withPackages (ps: [ ps.numpy ]);
        in
        {
          default = pkgs.buildNpmPackage {
            pname = "takt";
            version = (lib.importJSON ./package.json).version;
            src = self;

            npmDeps = pkgs.importNpmLock { npmRoot = ./.; };
            npmConfigHook = pkgs.importNpmLock.npmConfigHook;
            dontNpmBuild = true;

            # Store files are read-only and copyFileSync keeps that mode, so a later --force could not overwrite the copy.
            postPatch = ''
              substituteInPlace src/scaffolder/generate-project.mjs --replace-fail \
                'copyFileSync(gsap, join(root, "assets", "vendor", "gsap.min.js"));' \
                'writeFileSync(join(root, "assets", "vendor", "gsap.min.js"), readFileSync(gsap));'
            '';

            makeWrapperArgs = [
              "--prefix PATH : ${lib.makeBinPath [ pkgs.ffmpeg-headless ]}"
              "--set-default TAKT_PYTHON ${python}/bin/python3"
            ];

            meta = {
              description = "Beat-grid & impact-frame auto-cutter and exFAT preflight CLI for HyperFrames";
              homepage = "https://github.com/LuckyToShine/takt";
              license = lib.licenses.mit;
              mainProgram = "takt";
            };
          };
        });
    };
}
