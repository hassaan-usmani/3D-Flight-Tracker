# 3D aircraft models

The `.glb` / `.gltf` files in this folder are the **original** models (glTF 1.0,
written by `collada2gltf`). They are never modified. `npm run convert-models`
(also part of `npm run setup`) turns them into glTF 2.0 copies in `gltf2/`,
which is what the browser loads. `gltf2/` is generated and not stored in git.

All models share one convention: +Y up, nose towards -Z, wings along X, units
in metres at real size.

## Source and licence: please fill in

The author and licence of these models are **not recorded** in the files
themselves. Before this repository is made public, or the models are
redistributed, find out where each one came from and what its licence allows,
and write it here, for example:

| File | Author / source | Licence |
| --- | --- | --- |
| `a320.glb` | ... | ... |

`millennium_falcon.gltf` is a fan model of a Lucasfilm design. The app never
uses it (the converter skips it on purpose). Remove it before publishing if you
cannot show you may distribute it.

To use your own models instead, replace the files here, keep the file names
(`a320.glb`, `b738.glb`, ...) and run `npm run convert-models`.
