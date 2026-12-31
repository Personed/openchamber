import { describe, expect, test } from "bun:test"
import { projectProviderCatalog } from "./provider-catalog"
import type { Model, Provider } from "./model"

// SAFETY: the projection only reads id, name, and variants; partial wire
// rows without a name are exactly what this test feeds it.
const model = (row: Partial<Model>): Model => row as Model
// SAFETY: the projection only reads id and name on providers.
const provider = (row: Partial<Provider>): Provider => row as Provider

describe("projectProviderCatalog", () => {
  test("falls back to the id when a provider or model arrives without a name", () => {
    const catalog = projectProviderCatalog(
      [model({ id: "subq-savant-1.5", providerID: "subq" }), model({ providerID: "subq" })],
      undefined,
      [provider({ id: "subq" }), provider({ name: "Nameless" })],
    )
    expect(catalog.providers.map((entry) => [entry.id, entry.name])).toEqual([["subq", "subq"]])
    expect(catalog.models.map((entry) => [entry.id, entry.name, entry.variants])).toEqual([
      ["subq-savant-1.5", "subq-savant-1.5", []],
    ])
  })

  test("keeps wire names and variants untouched", () => {
    const catalog = projectProviderCatalog(
      [model({ id: "m1", name: "Model One", variants: [{ id: "high" }] })],
      { modelID: "m1", providerID: "p1" },
      [provider({ id: "p1", name: "Provider One" })],
    )
    expect(catalog.providers[0]?.name).toBe("Provider One")
    expect(catalog.models[0]?.name).toBe("Model One")
    expect(catalog.models[0]?.variants).toEqual([{ id: "high" }])
    expect(catalog.default).toEqual({ id: "m1", providerID: "p1" })
  })
})
