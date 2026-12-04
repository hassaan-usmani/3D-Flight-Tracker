# 3D aircraft models

The `.glb` / `.gltf` files in this folder are the **original** models (glTF 1.0,
written by `collada2gltf`). They are never modified. `npm run convert-models`
(also part of `npm run setup`) turns them into glTF 2.0 copies in `gltf2/`,
which is what the browser loads. `gltf2/` is generated and not stored in git.

All models share one convention: +Y up, nose towards -Z, wings along X, units
in metres at real size.

To use your own models instead, replace the files here, keep the file names
(`a320.glb`, `b738.glb`, ...) and run `npm run convert-models`.
