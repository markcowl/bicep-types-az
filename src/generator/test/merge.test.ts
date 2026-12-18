// Copyright (c) Microsoft Corporation.
// Licensed under the MIT License.
import { selectIndexedTypeFiles } from '../src/merge';

describe('selectIndexedTypeFiles', () => {
  it('prefers TypeSpec output per provider and api-version over preserved AutoRest output', () => {
    const files = [
      '_legacy/keyvault/microsoft.keyvault/2023-07-01/types.json',
      '_legacy/keyvault/microsoft.keyvault/2025-05-01/types.json',
      '_legacy/keyvault_1/Microsoft.KeyVault/2026-02-01/types.json',
      '_tsp/keyvault/microsoft.keyvault/2025-05-01/types.json',
      '_tsp/keyvault/microsoft.keyvault/2026-02-01/types.json',
      '_legacy/dns/microsoft.network/2026-02-01/types.json',
      'compute/microsoft.compute/2025-05-01/types.json',
    ];

    expect(selectIndexedTypeFiles(files)).toEqual([
      '_legacy/keyvault/microsoft.keyvault/2023-07-01/types.json',
      '_tsp/keyvault/microsoft.keyvault/2025-05-01/types.json',
      '_tsp/keyvault/microsoft.keyvault/2026-02-01/types.json',
      '_legacy/dns/microsoft.network/2026-02-01/types.json',
      'compute/microsoft.compute/2025-05-01/types.json',
    ]);
  });
});
