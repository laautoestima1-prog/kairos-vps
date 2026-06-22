'use strict';
/*
 * Clasificador de sección por reglas/palabras clave.
 * Sin modelo, sin aleatoriedad. Misma entrada → misma sección, siempre.
 *
 * ORDEN IMPORTA: la primera sección que coincide gana.
 * Las más específicas van primero; "gasto" va al final porque sus keywords
 * son más genéricas ("cuanto", "costo") y sobrecargarían a secciones específicas.
 *
 * Importado por vps/server.js y por los tests de determinismo.
 */

const KEYWORDS = {
  sueno:     ['sueno', 'sueño', 'dream', 'prescripcion', 'prescripción'],
  ventana:   ['ventana', 'plan', 'limite', 'límite', 'tope', 'capacidad'],
  memoria:   ['memoria', 'recuerdo', 'recuerda', 'archivo'],
  proyectos: ['proyecto'],
  skills:    ['skill', 'habilidad'],
  modelos:   ['modelo', 'fable', 'opus', 'sonnet', 'haiku', 'claude'],
  tokens:    ['token', 'entrada', 'salida', 'cache', 'caché'],
  actividad: ['actividad', 'mensaje', 'semana', 'dia', 'día', 'activo', 'trabaj', 'jornada'],
  // gasto va ÚLTIMO: "cuanto/cuánto" son interrogativos genéricos que aparecen en
  // cualquier pregunta; al ir último, las secciones específicas ganan primero.
  gasto:     ['gasto', 'dolar', 'costo', 'precio', 'dinero', 'plata', 'pago', 'cuanto', 'cuánto'],
};

/*
 * Normaliza texto: minúsculas + quita diacríticos.
 * Determinista: misma entrada → mismo resultado en cualquier entorno.
 */
function normalizar(text) {
  return (text || '')
    .toLowerCase()
    .normalize('NFD')
    .replace(/[̀-ͯ]/g, '');
}

/*
 * Devuelve la primera sección que coincide, o null.
 * El orden de KEYWORDS define la prioridad.
 */
function classify(text) {
  const t = normalizar(text);
  for (const [sec, keys] of Object.entries(KEYWORDS)) {
    if (keys.some(k => t.includes(normalizar(k)))) return sec;
  }
  return null;
}

module.exports = { classify, KEYWORDS, normalizar };
