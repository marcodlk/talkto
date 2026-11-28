Type declarations for the parts of `@plannotator/ui` the review frame uses. The package ships
TypeScript source written for looser compiler settings than TalkTo's, so `tsconfig.json` maps
`@plannotator/ui/*` here for type checking; Vite bundles the real package. Keep these in step
with the pinned version in `apps/web/package.json` when upgrading.
