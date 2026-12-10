# dys-api-stock

Microservicio para consulta y actualización de stock, con notificaciones automáticas a Telegram.

## Requisitos

- Node.js >= 20.19.0 (requisito del driver mongodb 7 que usa mongoose 9; la imagen
  `node:20-slim` del Dockerfile cumple, verificado en v20.20.2)
- MongoDB (URI en variable de entorno)
- Bot de Telegram (TOKEN y CHAT_ID en variables de entorno)

## Dependencias y lockfiles

- La instalación de entrega (Dockerfile y CI) usa **pnpm**: `pnpm install --prod
  --frozen-lockfile --ignore-scripts` con `pnpm-lock.yaml`. Ese es el lockfile de
  referencia y el único al que aplica la política de `.npmrc`
  (`minimum-release-age`, overrides, hosts permitidos).
- `package-lock.json` se mantiene coherente para un `npm ci` local: mismas versiones
  de `mongoose`/`mongodb`/`express`/`axios` que `pnpm-lock.yaml`, aunque npm no
  implementa `minimum-release-age` ni lee `pnpm.overrides`.

## Instalación y uso en local

1. Clonar el repositorio:
   ```bash
   git clone <url-repo> dys-api-stock
   cd dys-api-stock
   ```
2. Instalar dependencias:
   ```bash
   npm install
   ```
3. Ejecutar en modo desarrollo:
   ```bash
   npm run dev
   ```
4. Probar endpoints (todas las rutas `/api` requieren el header `x-api-key`):
   ```bash
   GET /api/stock/:sku
   GET /api/batch/sku?skus=111,222,333
   GET /api/stock/search?q=cafe&limit=10
   POST /api/stock con JSON { sku, stock, location }
   ```

## Búsqueda de productos — `GET /api/stock/search`

Búsqueda de solo lectura usada para elegir un SKU interno al configurar un mapping
(contrato C5, spec S28).

### Parámetros

| Parámetro | Reglas |
| --- | --- |
| `q` | Obligatorio. Se recorta (`trim`) y debe tener entre 2 y 64 caracteres (también después de normalizar); si no, `400 {"error":"invalid_query"}`. |
| `limit` | Opcional. Ausente ⇒ 10. Máximo 20 (un valor mayor se recorta a 20). Un `limit` explícito que **no** sea un entero positivo (texto, `0`, negativo, decimal, vacío o repetido) ⇒ `400 {"error":"invalid_query"}`. |

### Coincidencia

- Subcadena sobre `title` con el texto del usuario **escapado** (un `.` o `a+b` se
  buscan literalmente, nunca como regex).
- Sin distinguir mayúsculas (`i`) ni acentos: cada letra de la consulta se expande a
  una clase de caracteres (`a` ⇒ `[aáàâäã]`, `n` ⇒ `[nñ]`, `c` ⇒ `[cç]`, `y` ⇒ `[yýÿ]`,
  etc.). Así funciona sobre los datos existentes, tal como están escritos en la
  planilla, sin normalización almacenada ni migración de datos.
- Sin depender de la composición Unicode: la consulta se normaliza a NFD y se le
  quitan las marcas diacríticas (`U+0300`–`U+036F`), y el regex tolera marcas
  combinantes después de cada letra. Así `café` (precompuesto o descompuesto) y
  `cafe` coinciden, y un título guardado descompuesto (`Azu` + `U+0301` + `car`)
  coincide con `azucar`. No se normalizan ni migran los datos.
- Si `q` es numérico también se busca el `sku` exacto.
- La búsqueda hace dos lecturas, ambas de solo lectura y con `maxTimeMS: 3000`
  (cota de 3 s del contrato): (1) las filas cuyo título coincide (o el SKU exacto);
  (2) una sola lectura `{sku: {$in: [...]}}` con **todas** las ubicaciones de los
  SKUs seleccionados (como máximo `limit`).

### No se agrega índice

La predicado de título es un regex no anclado, sin distinguir mayúsculas ni acentos,
y ese tipo de búsqueda no puede usar un índice sobre `title`; el índice único
existente `{ sku: 1, location: 1 }` ya cubre la rama de SKU exacto. Por eso no se
agrega ningún índice nuevo (ni se migran datos).

### Respuesta

Un objeto `items` con una entrada por `sku` (`sku` como string). `total` suma
**todas** las filas (ubicaciones) de ese SKU, no solo las que coincidieron con el
título; `title` es el título de la fila que coincidió. Las ubicaciones van ordenadas
por nombre e incluyen `stockItemId` (string) cuando la fila lo tiene; si no, la clave
se omite. Se incluyen las filas con stock 0. El orden es: coincidencia exacta de SKU
primero y luego por `title` (desempate por `sku`).

```json
{
  "items": [
    {
      "sku": "405",
      "title": "Zapato Azul",
      "total": 8,
      "locations": [
        { "location": "BODEGA", "stock": 5, "stockItemId": "item-405-bodega" },
        { "location": "TIENDA", "stock": 3 }
      ]
    },
    {
      "sku": "888",
      "title": "Bolsa 405",
      "total": 0,
      "locations": [{ "location": "BODEGA", "stock": 0 }]
    }
  ]
}
```

La ruta `/stock/search` se declara antes de `/stock/:sku` para que `search` no se
interprete como un SKU.

## Tests

```bash
npm test
```

- `node --test` corre la suite; las rutas HTTP se prueban montando la app real con
  `createApp({ repository })` y un repositorio inyectado.
- La prueba de integración con replica set es opt-in: requiere `MONGODB_URI` y
  `MONGODB_DB_NAME=inventoryErpDB_p1_validation`; si faltan, se omite.
