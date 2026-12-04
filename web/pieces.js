/* Arbiter's own chess piece set: flat, weighted silhouettes drawn for this
 * project on a 100x100 grid. Each piece is one outline path plus details. */
(function (root) {
  'use strict';

  // Silhouettes (outline) and detail strokes for each piece type.
  var SHAPES = {
    p: {
      body: 'M50 16a13 13 0 0 1 9.6 21.8c4.3 2.4 7.2 6.6 7.2 11.6h-6.2c3.6 8.6 9.4 16.4 14.4 23.6c2 2.9 2.8 5.5 2.8 9.4H22.2c0-3.9.8-6.5 2.8-9.4c5-7.2 10.8-15 14.4-23.6h-6.2c0-5 2.9-9.2 7.2-11.6A13 13 0 0 1 50 16z',
      details: []
    },
    r: {
      body: 'M24 14h11v8h9.5v-8h11v8H65v-8h11v20l-8 6v26l7 8c1.6 1.8 2.4 3.6 2.4 8.4H22.6c0-4.8.8-6.6 2.4-8.4l7-8V40l-8-6z',
      details: ['M32 40h36', 'M32 66h36']
    },
    n: {
      body: 'M27 84.4c0-9.4 2.6-15.6 9.6-21.6c5-4.3 8.6-8.2 9.4-13.2c-3.6 2.6-7.4 3.4-11.2 2.6l-6.4 5.4c-3 2.4-7.4 1.4-9-2.2l-1.6-3.6c-1-2.4-.4-5 1.4-6.8L40 22.6l1.6-8.4c.3-1.6 2.3-2.2 3.4-1L51.8 20C70 21.6 81 36 81 56.4c0 11.2-2 19.6-4.8 28z',
      details: ['M45.6 31.6a2.8 2.8 0 1 1-.1 0z', 'M26.6 48.4l3.4-2.4', 'M51 22.4c9 3 15.4 10.6 17.4 21']
    },
    b: {
      body: 'M50 9.6a5.6 5.6 0 0 1 3.4 10c9.4 6.4 15.6 15.4 15.6 25.4c0 7-3.4 11.8-8.2 14.8h4.6v7.6h-4.4c3.4 4.4 8.4 6.6 12.8 8.6c2.6 1.2 3.8 3.6 3.8 8.4H22.4c0-4.8 1.2-7.2 3.8-8.4c4.4-2 9.4-4.2 12.8-8.6h-4.4v-7.6h4.6c-4.8-3-8.2-7.8-8.2-14.8c0-10 6.2-19 15.6-25.4a5.6 5.6 0 0 1 3.4-10z',
      details: ['M53.2 30.4L45 41.6', 'M40 63.6h20']
    },
    q: {
      body: 'M30.6 64L20 27.4l13.4 18L35 24l9.2 21.4L50 19.6l5.8 25.8L65 24l1.6 21.4l13.4-18L69.4 64zM30.6 64h38.8l3.2 8.4c4.2 1.6 6.6 3.8 6.6 12H20.8c0-8.2 2.4-10.4 6.6-12z',
      extra: ['M20 18.6a5.2 5.2 0 1 1 0 10.4a5.2 5.2 0 1 1 0-10.4z', 'M35 14.6a5.2 5.2 0 1 1 0 10.4a5.2 5.2 0 1 1 0-10.4z',
        'M50 10a5.4 5.4 0 1 1 0 10.8a5.4 5.4 0 1 1 0-10.8z', 'M65 14.6a5.2 5.2 0 1 1 0 10.4a5.2 5.2 0 1 1 0-10.4z',
        'M80 18.6a5.2 5.2 0 1 1 0 10.4a5.2 5.2 0 1 1 0-10.4z'],
      details: ['M30.6 64h38.8']
    },
    k: {
      body: 'M46.4 6h7.2v7.2h7v7h-7v7.4c3.2.8 5.6 2.4 7.2 4.6c3.4-2.8 7.6-4.2 12-4.2c7.6 0 13.2 5.6 13.2 13.2c0 9.4-7 17-15.4 21.6v4.8l3 6.4c3.6 1.6 6 3.4 6 10.4H20.4c0-7 2.4-8.8 6-10.4l3-6.4v-4.8C21 58.8 14 51.2 14 41.8c0-7.6 5.6-13.2 13.2-13.2c4.4 0 8.6 1.4 12 4.2c1.6-2.2 4-3.8 7.2-4.6v-7.4h-7v-7h7z',
      details: ['M29.4 63.6h41.2', 'M50 37.6v24']
    }
  };

  var PALETTE = {
    w: { top: '#FFFFFF', bottom: '#DCD8CF', stroke: '#2E2B28', detail: '#2E2B28' },
    b: { top: '#4A4642', bottom: '#1D1B19', stroke: '#141312', detail: '#B9B3A8' }
  };

  // SVG markup for a piece, e.g. svg('w', 'n').
  function svg(color, type) {
    var shape = SHAPES[type], c = PALETTE[color], id = 'g' + color + type;
    var details = shape.details.map(function (d) {
      return '<path d="' + d + '" fill="none" stroke="' + c.detail + '" stroke-width="3.6" stroke-linecap="round" stroke-linejoin="round"/>';
    }).join('');
    return '<svg xmlns="http://www.w3.org/2000/svg" viewBox="4 3 92 92" aria-hidden="true">' +
      '<defs><linearGradient id="' + id + '" x1="0" y1="0" x2="0" y2="1"><stop offset="0" stop-color="' + c.top + '"/>' +
      '<stop offset="1" stop-color="' + c.bottom + '"/></linearGradient></defs>' +
      '<path d="' + shape.body + '" fill="url(#' + id + ')" stroke="' + c.stroke + '" stroke-width="4" stroke-linejoin="round"/>' +
      (shape.extra || []).map(function (d) {
        return '<path d="' + d + '" fill="url(#' + id + ')" stroke="' + c.stroke + '" stroke-width="4"/>';
      }).join('') + details + '</svg>';
  }

  var cache = {};
  function dataUri(color, type) {
    var key = color + type;
    if (!cache[key]) cache[key] = 'url("data:image/svg+xml;charset=utf-8,' + encodeURIComponent(svg(color, type)) + '")';
    return cache[key];
  }

  var api = { svg: svg, dataUri: dataUri, SHAPES: SHAPES };
  if (typeof module !== 'undefined' && module.exports) module.exports = api;
  else root.ArbiterPieces = api;
})(typeof self !== 'undefined' ? self : this);
