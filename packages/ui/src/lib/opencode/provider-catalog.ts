import { compact, type Model, type ModelRef, type Provider } from "./model"
import { withZenName } from "./providerDisplayName"

export type ProviderCatalog = {
  providers: Provider[]
  models: Model[]
  default?: ModelRef
}

export const projectProviderCatalog = (
  models: readonly Model[],
  fallback: { modelID: string; providerID: string } | null | undefined,
  providers: readonly Provider[],
): ProviderCatalog => compact({
  providers: providers
    .filter((provider) => provider?.id)
    .map((provider) => withZenName({ ...provider, name: provider.name || provider.id })),
  models: models
    .filter((model) => model?.id)
    .map((model) => ({
      ...model,
      name: model.name || model.id,
      variants: Array.isArray(model.variants) ? model.variants : [],
    })),
  default: fallback ? { id: fallback.modelID, providerID: fallback.providerID } : undefined,
})
