# NEXUS AI — public backend starter

## Qué incluye
- Web responsive servida por Express.
- Backend `/api/analyze` conectado a OpenAI Responses API.
- Catálogo de campeones e imágenes desde Riot Data Dragon.
- Dataset de estadísticas agregadas con filtros por rol, elo y región.
- Importación protegida del dataset (`/api/admin/stats/import`).
- Rate limiting básico y validación de entradas.
- Las respuestas distinguen estadísticas verificadas de orientación estratégica general.

## Requisitos
- Node.js 20+
- Una API key de OpenAI (facturación de API separada de ChatGPT).
- Para publicar una app de League of Legends, registrar el producto en Riot Developer Portal y obtener una Production API Key si se usan APIs de Riot.

## Ejecutar localmente
```bash
cp .env.example .env
# Edita .env y configura OPENAI_API_KEY, OPENAI_MODEL y ADMIN_IMPORT_TOKEN
npm install
npm start
```
Abre http://localhost:3000

## Variables de entorno
- `OPENAI_API_KEY`: secreto de OpenAI; solo en servidor.
- `OPENAI_MODEL`: modelo disponible en tu cuenta. Por defecto `gpt-6-luna`; cambia el valor si tu proyecto usa otro modelo.
- `RIOT_API_KEY`: reservado para el módulo de Riot API / Match-V5. No se expone al navegador.
- `ADMIN_IMPORT_TOKEN`: token fuerte para proteger la importación de datos.

## Estadísticas: estado honesto del producto
Riot Data Dragon entrega contenido estático (campeones, objetos, runas, iconos), no un endpoint listo de win rate/counters/builds por elo.
El endpoint `/api/analyze` solo incorpora estadísticas cuando `data/champion-stats.json` contiene registros importados.
No se incluyen datos ficticios. El endpoint de importación acepta:
```json
{
  "source": "Nombre del proveedor o pipeline autorizado",
  "updatedAt": "2026-12-29T12:00:00Z",
  "records": [
    {
      "champion": "Ahri",
      "opponent": "Zed",
      "role": "Mid",
      "rank": "Emerald",
      "region": "EUW",
      "patch": "16.24",
      "games": 250,
      "wins": 132,
      "pickRate": 8.2,
      "banRate": 2.1,
      "runes": ["..."],
      "skillOrder": "Q > W > E",
      "items": ["..."],
      "source": "Proveedor autorizado / pipeline propio",
      "updatedAt": "2026-12-29T12:00:00Z"
    }
  ]
}
```
Importar:
```bash
curl -X POST http://localhost:3000/api/admin/stats/import \
  -H "Content-Type: application/json" \
  -H "x-admin-token: $ADMIN_IMPORT_TOKEN" \
  --data-binary @stats.json
```
Los valores anteriores son solo un ejemplo de formato, NO estadísticas reales.

## Cómo completar el motor de estadísticas
Para estadísticas públicas fiables hay que seleccionar una fuente con permiso de uso comercial/redistribución o construir un pipeline propio usando datos que la API de Riot permita recopilar.
La Riot API oficial permite consultar datos de cuentas, ligas y partidas, pero no ofrece directamente un endpoint global de win rates de campeones por elo. Un pipeline propio requiere:
1. Acceso Production aprobado y revisión de políticas.
2. Descubrir jugadores/partidas por región y tier/división según los endpoints permitidos.
3. Descargar Match-V5 y normalizar picks, bans, rol, resultado, parche, objetos y runas.
4. Deduplicar partidas, filtrar remakes/modos no deseados y calcular muestras.
5. Actualizar por parche y conservar el origen/fecha de cada métrica.
6. Mostrar tamaños de muestra e intervalos/advertencias; evitar presentar muestras pequeñas como verdad.

El endpoint de importación es el contrato de entrada para ese pipeline. No uses scraping de sitios como U.GG/OP.GG sin permiso o API autorizada.

## Publicación gratuita inicial (recomendación: Railway)
Railway Free ofrece actualmente $5 de uso de recursos por ciclo mensual, servicios que duermen al estar inactivos y un dominio `*.up.railway.app`. No equivale a hosting ilimitado ni garantiza disponibilidad continua. Consulta sus límites antes de abrirlo al público.

1. Crea un repositorio privado en GitHub y sube el contenido de esta carpeta.
2. Entra en Railway y crea un proyecto desde ese repositorio.
3. En el servicio, abre **Variables** y añade:
   - `OPENAI_API_KEY` = tu clave de OpenAI (solo aquí, nunca en GitHub ni en el navegador).
   - `OPENAI_MODEL` = `gpt-6-luna` (o el modelo habilitado en tu proyecto).
   - `ADMIN_IMPORT_TOKEN` = una cadena aleatoria larga.
   - `STATS_FILE` = `/data/champion-stats.json`
   - `NODE_ENV` = `production`
4. En **Volumes**, crea un volumen y móntalo en `/data`. Así el dataset importado persiste entre reinicios.
5. Comprueba que el servicio usa `npm start`. Railway puede detectar `package.json` automáticamente.
6. Espera al despliegue y abre el dominio público asignado. Comprueba `/api/health`.
7. Configura un límite de gasto en el panel de OpenAI y monitoriza el uso. El hosting gratuito no hace gratuitas las llamadas de IA.

Si Railway agota los $5 de recursos del mes, el servicio puede detenerse hasta el siguiente ciclo o hasta que se amplíe el plan. Para una prueba aún más sencilla puedes usar Render Free, pero su servicio duerme tras 15 minutos sin tráfico y su disco local es efímero; no guardes allí el dataset en JSON como almacenamiento permanente.

## Antes de invitar a jugadores
El límite diario por IP de esta versión es una protección básica en memoria, no un sistema antiabuso robusto. Antes de una apertura amplia añade Redis/DB para límites compartidos, autenticación opcional, CAPTCHA, registro de costes, alertas y un presupuesto máximo. El usuario final nunca debe poder enviar ni leer tu clave de OpenAI.

Añade una política de privacidad, términos, contacto y el aviso legal de Riot exigido por sus políticas. Riot requiere registrar/auditar los productos y no permite usar una Development API Key para consumo público. La Production Key se solicita desde el portal cuando la aplicación está suficientemente terminada.

## Riot policy
Riot indica que los productos que sirven a jugadores deben registrarse incluso si no usan APIs documentadas. Para consumo público se necesita Production API Key; una development key expira cada 24 horas y una personal key no está permitida para consumo público. Revisa las políticas actuales antes del lanzamiento.
