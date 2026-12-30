# tapcheck

[English](README.md) · **Español**

**Tu app funciona en tu celular. ¿Funciona en los otros seis?**

Habla español e inglés: usa el idioma de tu sistema, o agrega `--lang es` o `--lang en`.

tapcheck abre tu app web en un Chrome oculto en 7 tamaños de celular, en modo claro y oscuro, la toca por todos lados como alguien impaciente y te entrega un reporte con fotos.

![tapcheck encontrando errores en 7 celulares](docs/tapcheck.gif)

Encuentra lo que las pruebas unitarias nunca ven:

| Problema | Ejemplo |
|---|---|
| **Tapado** | Una barra fija queda encima de tu botón Guardar |
| **Cortado** | Texto cortado por la mitad sin puntos suspensivos |
| **Se sale** | La página se desplaza hacia los lados en un celular de 360 px |
| **Muy chico** | Un área táctil de 24 px |
| **Contraste** | Gris sobre crema, ilegible al aire libre |
| **Errores** | Un toque que lanza un error en la consola |
| **Toques muertos** | Un botón que no hace absolutamente nada |

## Pruébalo

Necesitas Node 22 o más y Chrome. No hay nada que instalar y no tiene dependencias: es un solo archivo.

```bash
git clone https://github.com/equipoinvisible/tapcheck && cd tapcheck
npm run demo          # una tienda chica con un error de cada tipo
open report/report.html
```

En tu propia app:

```bash
node tapcheck.mjs --site ./dist --out ./report
node tapcheck.mjs --site http://127.0.0.1:5173 --out ./report --routes /,/settings --phones quick
```

| Opción | Qué hace |
|---|---|
| `--site` | Una carpeta con tu build, o una URL local |
| `--out` | Dónde va el reporte (`report.html`, `report.json` y fotos) |
| `--phones` | `quick` (3 tamaños) o `all` (7) |
| `--steps` | Toques por celular. Por defecto 60 |
| `--routes` | Pantallas desde las que empezar, separadas por coma |
| `--setup` | Un archivo `.js` que corre primero en la página: iniciar sesión con un usuario de prueba, saltar el onboarding |
| `--seed` | Misma semilla, mismos toques. Útil para repetir un error |

## Hecho para agentes de programación

Los agentes escriben interfaz más rápido de lo que nadie puede revisarla. Pon esto en tu `AGENTS.md` o `CLAUDE.md`:

```md
Antes de decir que un cambio de interfaz está listo, ejecuta
`node tapcheck.mjs --site <build> --out <tmp> --phones quick`
y lee report.json. Corrige errores, tapado, cortado y se_sale. Si reporta 0 toques, la corrida no cuenta.
```

## Seguro por defecto

- Solo corre contra una carpeta o `127.0.0.1`. Rechaza cualquier otra dirección.
- Bloquea peticiones externas mientras toca, para que una prueba nunca escriba en tu backend real. Google Fonts y jsDelivr están permitidos.
- Chrome se mantiene oculto y usa un perfil desechable.

## Lo que no hace

Es Chrome a tamaño de celular, no un iPhone real: no prueba Safari, la cámara ni el GPS. Las apps que dejan pantallas viejas montadas debajo pueden dar falsos avisos de «tapado», así que mira la foto.

Los comentarios del código están en español. Las claves en `report.json` también: `tapado` (covered), `cortado` (clipped), `se_sale` (overflow), `chico` (too small), `contraste` (contrast), `dudoso` (dead tap).

## Licencia

MIT
