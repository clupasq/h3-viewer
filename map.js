const clamp = (value, min, max) => Math.min(Math.max(value, min), max);

const GeoUtils = {
  EARTH_RADIUS_METERS: 6371000,

  radiansToDegrees: (r) => (r * 180) / Math.PI,
  degreesToRadians: (d) => (d * Math.PI) / 180,

  getDistanceOnEarthInMeters: (lat1, lon1, lat2, lon2) => {
    const lat1Rad = GeoUtils.degreesToRadians(lat1);
    const lat2Rad = GeoUtils.degreesToRadians(lat2);
    const lonDelta = GeoUtils.degreesToRadians(lon2 - lon1);
    const x =
      Math.sin(lat1Rad) * Math.sin(lat2Rad) +
      Math.cos(lat1Rad) * Math.cos(lat2Rad) * Math.cos(lonDelta);
    return (
      GeoUtils.EARTH_RADIUS_METERS * Math.acos(Math.max(Math.min(x, 1), -1))
    );
  },
};

/**
 * The Web Mercator projection. Converts between lat/lng and "world pixels":
 * positions on a square image of the whole world, at a given zoom level.
 */
const WebMercator = {
  TILE_SIZE: 256,
  MAX_LATITUDE: 85.0511287798, // the latitude at which the world is a square

  worldSize: (zoom) => WebMercator.TILE_SIZE * 2 ** zoom,

  project: (lat, lng, zoom) => {
    const worldSize = WebMercator.worldSize(zoom);
    const latRad = GeoUtils.degreesToRadians(
      clamp(lat, -WebMercator.MAX_LATITUDE, WebMercator.MAX_LATITUDE),
    );
    return {
      x: (lng / 360 + 0.5) * worldSize,
      y: (0.5 - Math.asinh(Math.tan(latRad)) / (2 * Math.PI)) * worldSize,
    };
  },

  unproject: (x, y, zoom) => {
    const worldSize = WebMercator.worldSize(zoom);
    const latRad = Math.atan(Math.sinh(2 * Math.PI * (0.5 - y / worldSize)));
    return {
      lat: GeoUtils.radiansToDegrees(latRad),
      lng: (x / worldSize - 0.5) * 360,
    };
  },
};

/**
 * Downloads map tiles and keeps the most recently used ones in memory.
 */
class TileCache {
  static MAX_TILES = 500;

  constructor(tileUrl, onTileLoaded) {
    this.tileUrl = tileUrl;
    this.onTileLoaded = onTileLoaded;
    this.images = new Map(); // ordered from least to most recently used
  }

  /** Start downloading a tile, unless that was already done. */
  request(z, x, y) {
    const key = `${z}/${x}/${y}`;
    let image = this.images.get(key);
    if (image) {
      this.images.delete(key); // it's added back below, as the most recent
    } else {
      image = new Image();
      image.onload = this.onTileLoaded;
      image.src = this.tileUrl(z, x, y);
    }
    this.images.set(key, image);

    if (this.images.size > TileCache.MAX_TILES) {
      const leastRecentlyUsed = this.images.keys().next().value;
      this.images.delete(leastRecentlyUsed);
    }
  }

  /** Return the image of a tile, or undefined if it's not available (yet). */
  getLoaded(z, x, y) {
    const image = this.images.get(`${z}/${x}/${y}`);
    return image?.complete && image.naturalWidth > 0 ? image : undefined;
  }
}

/**
 * An interactive map, drawn on a canvas. It knows nothing about H3: it shows
 * the tiles, handles user input, and lets its owner draw on top, by assigning:
 *
 * - onViewChange():              the visible area changed; called before drawing
 * - onDraw():                    time to call drawPolygon() and drawLabel()
 * - onClick({ lat, lng, x, y }): the map was clicked or tapped
 * - onHover({ lat, lng, x, y }): the mouse is over another location, because
 *                                it moved or the map did; null when it left
 *
 * The world is shown only once. When zoomed out so far that there's space around
 * it, that space stays empty and doesn't react to clicking or hovering.
 *
 * x and y are always in pixels, relative to the top-left corner of the map.
 */
class MapView {
  static DRAG_THRESHOLD_PX = 4;
  static KEYBOARD_PAN_PX = 80;
  static WHEEL_PX_PER_ZOOM_LEVEL = 300;
  static TRACKPAD_PINCH_PX_PER_ZOOM_LEVEL = 60;
  static WHEEL_PX_PER_LINE = 33;
  static MAX_LABEL_FONT_PX = 16;
  static MIN_LABEL_FONT_PX = 7;

  constructor(
    container,
    { tileUrl, attribution, minZoom, maxZoom, maxTileZoom },
  ) {
    this.container = container;
    this.minZoom = minZoom;
    this.maxZoom = maxZoom;
    this.maxTileZoom = maxTileZoom;
    this.tiles = new TileCache(tileUrl, () => this.scheduleRender());

    this.lat = 0;
    this.lng = 0;
    this.zoom = minZoom;
    this.mousePosition = null; // null when the mouse isn't over the map

    this.onViewChange = () => {};
    this.onDraw = () => {};
    this.onClick = () => {};
    this.onHover = () => {};

    this.createElements(attribution);
    this.listenToPointer();
    this.listenToWheel();
    this.listenToKeyboard();

    this.resize();
    new ResizeObserver(() => {
      this.resize();
      this.render(); // right away, because resizing has cleared the canvas
    }).observe(container);
  }

  // ---------- Setup ----------

  createElements(attribution) {
    this.container.classList.add("map");

    this.canvas = document.createElement("canvas");
    this.canvas.tabIndex = 0; // allow keyboard focus
    this.canvas.setAttribute("aria-label", "Map");
    this.context = this.canvas.getContext("2d");

    const zoomButtons = document.createElement("div");
    zoomButtons.className = "map-zoom";
    zoomButtons.append(
      this.createZoomButton("+", "Zoom in", 1),
      this.createZoomButton("\u2212", "Zoom out", -1),
    );

    const attributionElement = document.createElement("div");
    attributionElement.className = "map-attribution";
    attributionElement.innerHTML = attribution;

    this.container.append(this.canvas, zoomButtons, attributionElement);
  }

  createZoomButton(text, title, levels) {
    const button = document.createElement("button");
    button.type = "button";
    button.textContent = text;
    button.title = title;
    button.setAttribute("aria-label", title);
    button.addEventListener("click", () => this.stepZoom(levels));
    return button;
  }

  resize() {
    const pixelRatio = window.devicePixelRatio || 1;
    this.width = this.container.clientWidth;
    this.height = this.container.clientHeight;
    this.canvas.width = Math.round(this.width * pixelRatio);
    this.canvas.height = Math.round(this.height * pixelRatio);
    this.pixelRatio = pixelRatio;
    this.setView({}); // the same view might not fit in the new size
  }

  // ---------- View ----------

  /** Move the map. Whatever is left out (lat, lng or zoom) doesn't change. */
  setView({ lat = this.lat, lng = this.lng, zoom = this.zoom }) {
    this.zoom = clamp(zoom, this.minZoom, this.maxZoom);

    // don't allow panning past the edges of the world
    const worldSize = WebMercator.worldSize(this.zoom);
    const keepInside = (center, viewSize) =>
      viewSize >= worldSize
        ? worldSize / 2
        : clamp(center, viewSize / 2, worldSize - viewSize / 2);
    const center = WebMercator.project(lat, lng, this.zoom);
    const allowedCenter = WebMercator.unproject(
      keepInside(center.x, this.width),
      keepInside(center.y, this.height),
      this.zoom,
    );
    this.lat = allowedCenter.lat;
    this.lng = allowedCenter.lng;

    this.viewChanged = true;
    this.scheduleRender();
  }

  /**
   * Pan and/or zoom, such that the location currently at the `from` position
   * ends up at the `to` position. All user input goes through here.
   */
  moveView(from, to, zoomDelta = 0) {
    const zoom = clamp(this.zoom + zoomDelta, this.minZoom, this.maxZoom);
    const { lat, lng } = this.toLatLng(from);
    const target = WebMercator.project(lat, lng, zoom);
    const center = WebMercator.unproject(
      target.x - to.x + this.width / 2,
      target.y - to.y + this.height / 2,
      zoom,
    );
    this.setView({ ...center, zoom });
  }

  /** Go to the next or previous whole zoom level, keeping `position` fixed. */
  stepZoom(levels, position = { x: this.width / 2, y: this.height / 2 }) {
    const newZoom = Math.round(this.zoom) + levels;
    this.moveView(position, position, newZoom - this.zoom);
  }

  /** The visible part of the world. */
  getBounds() {
    const { left, top, right, bottom } = this.getWorldRectangle();
    const topLeft = this.toLatLng({ x: left, y: top });
    const bottomRight = this.toLatLng({ x: right, y: bottom });
    return {
      north: topLeft.lat,
      west: topLeft.lng,
      south: bottomRight.lat,
      east: bottomRight.lng,
    };
  }

  /** The part of the canvas that is covered by the world. */
  getWorldRectangle() {
    const origin = this.getOrigin();
    const worldSize = WebMercator.worldSize(this.zoom);
    return {
      left: Math.max(-origin.x, 0),
      top: Math.max(-origin.y, 0),
      right: Math.min(worldSize - origin.x, this.width),
      bottom: Math.min(worldSize - origin.y, this.height),
    };
  }

  /** The world pixel shown in the top-left corner of the map. */
  getOrigin() {
    const center = WebMercator.project(this.lat, this.lng, this.zoom);
    return { x: center.x - this.width / 2, y: center.y - this.height / 2 };
  }

  toLatLng({ x, y }) {
    const origin = this.getOrigin();
    return WebMercator.unproject(origin.x + x, origin.y + y, this.zoom);
  }

  // ---------- Drawing ----------

  /** Draw on the next frame, no matter how many times this gets called. */
  scheduleRender() {
    if (this.renderScheduled) return;
    this.renderScheduled = true;
    requestAnimationFrame(() => {
      this.renderScheduled = false;
      this.render();
    });
  }

  render() {
    if (this.viewChanged) {
      this.viewChanged = false;
      this.origin = this.getOrigin();
      this.onViewChange();
      if (this.mousePosition) this.onHover(this.locate(this.mousePosition));
    }
    this.context.setTransform(this.pixelRatio, 0, 0, this.pixelRatio, 0, 0);
    this.context.clearRect(0, 0, this.width, this.height);

    this.context.save();
    this.clipToWorld();
    this.drawTiles();
    this.onDraw();
    this.context.restore();
  }

  /** Prevent drawing past the edges of the world. */
  clipToWorld() {
    const { left, top, right, bottom } = this.getWorldRectangle();
    this.context.beginPath();
    this.context.rect(left, top, right - left, bottom - top);
    this.context.clip();
  }

  drawTiles() {
    const tileZoom = Math.min(Math.round(this.zoom), this.maxTileZoom);
    const tileSize = WebMercator.TILE_SIZE * 2 ** (this.zoom - tileZoom);
    const lastTile = 2 ** tileZoom - 1;
    const { x: left, y: top } = this.origin;

    const fromX = Math.max(Math.floor(left / tileSize), 0);
    const fromY = Math.max(Math.floor(top / tileSize), 0);
    const toX = Math.min(Math.floor((left + this.width) / tileSize), lastTile);
    const toY = Math.min(Math.floor((top + this.height) / tileSize), lastTile);

    for (let x = fromX; x <= toX; x++) {
      for (let y = fromY; y <= toY; y++) {
        this.tiles.request(tileZoom, x, y);
        // round the edges, not the size, so there are no gaps between tiles
        this.drawTile(tileZoom, x, y, {
          left: Math.round(x * tileSize - left),
          top: Math.round(y * tileSize - top),
          right: Math.round((x + 1) * tileSize - left),
          bottom: Math.round((y + 1) * tileSize - top),
        });
      }
    }
  }

  /**
   * Draw a tile or, until it's loaded, the matching part of a tile from a lower
   * zoom level.
   */
  drawTile(z, x, y, { left, top, right, bottom }) {
    for (let levelsUp = 0; levelsUp <= z; levelsUp++) {
      const scale = 2 ** levelsUp;
      const image = this.tiles.getLoaded(
        z - levelsUp,
        Math.floor(x / scale),
        Math.floor(y / scale),
      );
      if (image) {
        const sourceSize = WebMercator.TILE_SIZE / scale;
        this.context.drawImage(
          image,
          (x % scale) * sourceSize,
          (y % scale) * sourceSize,
          sourceSize,
          sourceSize,
          left,
          top,
          right - left,
          bottom - top,
        );
        return;
      }
    }
  }

  /** Convert [lat, lng] pairs to positions on the canvas. */
  toPositions(latLngs) {
    return latLngs.map(([lat, lng]) => {
      const { x, y } = WebMercator.project(lat, lng, this.zoom);
      return { x: x - this.origin.x, y: y - this.origin.y };
    });
  }

  /**
   * Draw a polygon, given as a list of [lat, lng] pairs. It's only filled if
   * there is a fillColor, and only outlined if there is a strokeColor.
   */
  drawPolygon(
    latLngs,
    { fillColor, strokeColor, lineWidth = 1, lineDash = [] },
  ) {
    this.context.beginPath();
    for (const { x, y } of this.toPositions(latLngs)) {
      this.context.lineTo(x, y);
    }
    this.context.closePath();
    if (fillColor) {
      this.context.fillStyle = fillColor;
      this.context.fill();
    }
    if (strokeColor) {
      this.context.strokeStyle = strokeColor;
      this.context.lineWidth = lineWidth;
      this.context.lineJoin = "round";
      this.context.setLineDash(lineDash);
      this.context.stroke();
    }
  }

  /**
   * Draw a text in the middle of a polygon, sized to fit inside. Nothing is
   * drawn if the text would be too small to read.
   */
  drawLabel(text, latLngs) {
    const positions = this.toPositions(latLngs);
    const xs = positions.map(({ x }) => x);
    const ys = positions.map(({ y }) => y);
    const [left, right] = [Math.min(...xs), Math.max(...xs)];
    const [top, bottom] = [Math.min(...ys), Math.max(...ys)];

    const averageCharWidth = 0.6; // relative to the font size
    const fontSize = Math.min(
      (Math.min(right - left, bottom - top) * 0.9) /
        (text.length * averageCharWidth),
      MapView.MAX_LABEL_FONT_PX,
    );
    if (fontSize < MapView.MIN_LABEL_FONT_PX) return;

    this.context.font = `bold ${fontSize}px sans-serif`;
    this.context.textAlign = "center";
    this.context.textBaseline = "middle";
    this.context.fillStyle = "black";
    this.context.fillText(text, (left + right) / 2, (top + bottom) / 2);
  }

  // ---------- User input ----------

  getPosition(event) {
    const { left, top } = this.canvas.getBoundingClientRect();
    return { x: event.clientX - left, y: event.clientY - top };
  }

  /**
   * Describe a position the way onClick and onHover expect it. Returns null if
   * it's outside the world.
   */
  locate({ x, y }) {
    const { left, top, right, bottom } = this.getWorldRectangle();
    const isInWorld = x >= left && x <= right && y >= top && y <= bottom;
    return isInWorld ? { x, y, ...this.toLatLng({ x, y }) } : null;
  }

  /** Panning (mouse or one finger), pinch zooming, clicking and hovering. */
  listenToPointer() {
    const pressed = new Map(); // pointer id => last known position
    let isDragging = false;

    // The middle of the pressed fingers, and how far apart they are.
    const getGesture = () => {
      const [first, second = first] = pressed.values();
      return {
        center: { x: (first.x + second.x) / 2, y: (first.y + second.y) / 2 },
        spread: Math.max(Math.hypot(first.x - second.x, first.y - second.y), 1),
      };
    };

    this.canvas.addEventListener("pointerdown", (event) => {
      if (event.button !== 0) return;
      this.canvas.setPointerCapture(event.pointerId);
      pressed.set(event.pointerId, this.getPosition(event));
      isDragging = pressed.size > 1;
    });

    this.canvas.addEventListener("pointermove", (event) => {
      const position = this.getPosition(event);
      const isMouse = event.pointerType === "mouse";
      if (isMouse) this.mousePosition = position;

      const previous = pressed.get(event.pointerId);
      if (!previous) {
        if (isMouse) this.onHover(this.locate(position));
        return;
      }

      const distance = Math.hypot(
        position.x - previous.x,
        position.y - previous.y,
      );
      // a click is rarely perfectly still
      if (!isDragging && distance < MapView.DRAG_THRESHOLD_PX) return;

      isDragging = true;
      this.canvas.classList.add("dragging");
      const before = getGesture();
      pressed.set(event.pointerId, position);
      const after = getGesture();
      this.moveView(
        before.center,
        after.center,
        Math.log2(after.spread / before.spread),
      );
    });

    const release = (event) => {
      pressed.delete(event.pointerId);
      if (pressed.size === 0) this.canvas.classList.remove("dragging");
    };
    this.canvas.addEventListener("pointerup", release);
    this.canvas.addEventListener("pointercancel", release);

    this.canvas.addEventListener("pointerleave", (event) => {
      if (event.pointerType !== "mouse") return;
      this.mousePosition = null;
      this.onHover(null);
    });

    // Browsers send a click after dragging too, so isDragging is only reset by
    // the next pointerdown.
    this.canvas.addEventListener("click", (event) => {
      const location = this.locate(this.getPosition(event));
      if (location && !isDragging) this.onClick(location);
    });

    this.canvas.addEventListener("dblclick", (event) => {
      this.stepZoom(event.shiftKey ? -1 : 1, this.getPosition(event));
    });
  }

  listenToWheel() {
    this.canvas.addEventListener(
      "wheel",
      (event) => {
        event.preventDefault();
        const isInLines = event.deltaMode === WheelEvent.DOM_DELTA_LINE;
        const deltaPx =
          event.deltaY * (isInLines ? MapView.WHEEL_PX_PER_LINE : 1);
        // browsers report pinching on a trackpad as ctrl + wheel
        const pxPerZoomLevel = event.ctrlKey
          ? MapView.TRACKPAD_PINCH_PX_PER_ZOOM_LEVEL
          : MapView.WHEEL_PX_PER_ZOOM_LEVEL;
        const position = this.getPosition(event);
        this.moveView(
          position,
          position,
          clamp(-deltaPx / pxPerZoomLevel, -1, 1),
        );
      },
      { passive: false },
    );
  }

  listenToKeyboard() {
    const pan = (x, y) =>
      this.moveView(
        { x: x * MapView.KEYBOARD_PAN_PX, y: y * MapView.KEYBOARD_PAN_PX },
        { x: 0, y: 0 },
      );
    const actions = {
      ArrowLeft: () => pan(-1, 0),
      ArrowRight: () => pan(1, 0),
      ArrowUp: () => pan(0, -1),
      ArrowDown: () => pan(0, 1),
      "+": () => this.stepZoom(1),
      "=": () => this.stepZoom(1),
      "-": () => this.stepZoom(-1),
      _: () => this.stepZoom(-1),
    };

    this.canvas.addEventListener("keydown", (event) => {
      // leave browser shortcuts alone, such as ctrl and +
      if (event.ctrlKey || event.metaKey || event.altKey) return;
      const action = actions[event.key];
      if (!action) return;
      event.preventDefault();
      action();
    });
  }
}

const ZOOM_TO_H3_RES_CORRESPONDENCE = {
  0: 0,
  1: 0,
  2: 0,
  3: 0,
  4: 0,
  5: 1,
  6: 2,
  7: 3,
  8: 3,
  9: 4,
  10: 5,
  11: 6,
  12: 6,
  13: 7,
  14: 8,
  15: 9,
  16: 9,
  17: 10,
  18: 10,
  19: 11,
  20: 11,
  21: 12,
  22: 13,
  23: 14,
  24: 15,
};

const H3_RES_TO_ZOOM_CORRESPONDENCE = {};
for (const [zoom, res] of Object.entries(ZOOM_TO_H3_RES_CORRESPONDENCE)) {
  H3_RES_TO_ZOOM_CORRESPONDENCE[res] = Number(zoom);
}

const MIN_ZOOM = 0; // the whole world fits, even on a phone
const MAX_ZOOM = 24;

const getH3ResForMapZoom = (mapZoom) =>
  ZOOM_TO_H3_RES_CORRESPONDENCE[Math.round(mapZoom)];

const CELL_STYLE = { strokeColor: "#3388ff", lineWidth: 2 };
// these are drawn on top of the regular cells
const SELECTED_CELL_STYLE = {
  fillColor: "rgba(255, 214, 0, 0.3)",
  strokeColor: "#ffd600",
  lineWidth: 2,
};
const HIGHLIGHTED_CELL_STYLE = { fillColor: "rgba(51, 136, 255, 0.5)" };
const SIBLING_CELL_STYLE = { fillColor: "rgba(51, 136, 255, 0.3)" };
const PARENT_CELL_STYLE = {
  strokeColor: "rgba(51, 136, 255, 0.4)",
  lineWidth: 3,
  lineDash: [8, 6],
};

/**
 * Return the ids of all the cells that are at least partially within bounds.
 */
const getCellsInBounds = ({ north, south, east, west }, resolution) => {
  // H3 misinterprets polygons that are 180 degrees wide or more, so the area is
  // split into narrower strips.
  const STRIP_COUNT = 4;
  const stripWidth = (east - west) / STRIP_COUNT;
  const getCellsInStrip = (index) => {
    const stripWest = west + index * stripWidth;
    const stripEast = stripWest + stripWidth;
    return h3.polygonToCells(
      [
        [south, stripWest],
        [north, stripWest],
        [north, stripEast],
        [south, stripEast],
      ],
      resolution,
    );
  };

  const cells = [
    ...[...Array(STRIP_COUNT).keys()].flatMap(getCellsInStrip),
    // in case the area is too small to contain the center of any cell
    h3.latLngToCell((north + south) / 2, (east + west) / 2, resolution),
  ];

  // polygonToCells only returns the cells that have their center in the polygon.
  // Adding all neighbors covers the edges as well.
  return [...new Set(cells.flatMap((h3id) => h3.gridDisk(h3id, 1)))];
};

/**
 * Return the polygons to draw for a cell. They can extend past longitude -180 or
 * 180, as the map doesn't show anything there.
 */
const getCellPolygons = (h3id) => {
  const boundary = h3.cellToBoundary(h3id);
  // at(-1) is the last vertex, so this includes the edge closing the polygon
  const antimeridianCrossings = boundary.filter(
    ([, lng], i) => Math.abs(lng - boundary.at(i - 1)[1]) > 180,
  ).length;

  if (antimeridianCrossings === 0) return [boundary];

  // Going around a pole crosses the antimeridian once. Any other cell that
  // crosses it also has to come back.
  if (antimeridianCrossings % 2 === 1) return [getPolarCellPolygon(boundary)];

  // one part of the cell is at the eastern edge of the map, the other at the
  // western edge
  const atEasternEdge = boundary.map(([lat, lng]) => [
    lat,
    lng < 0 ? lng + 360 : lng,
  ]);
  const atWesternEdge = atEasternEdge.map(([lat, lng]) => [lat, lng - 360]);
  return [atEasternEdge, atWesternEdge];
};

/**
 * On the map, a cell containing a pole is a band that covers all longitudes,
 * between the cell's vertices and the top or bottom edge of the world.
 */
const getPolarCellPolygon = (boundary) => {
  const vertices = [...boundary].sort(([, lngA], [, lngB]) => lngA - lngB);
  const [firstLat, firstLng] = vertices[0];
  const [lastLat, lastLng] = vertices.at(-1);
  const poleLat = firstLat > 0 ? 90 : -90;
  return [
    [poleLat, lastLng - 360],
    [lastLat, lastLng - 360],
    ...vertices,
    [firstLat, firstLng + 360],
    [poleLat, firstLng + 360],
  ];
};

/**
 * Parse the current Query String and return its components as an object.
 */
const parseQueryString = () => {
  const queryString = window.location.search;
  const query = {};
  const pairs = (
    queryString[0] === "?" ? queryString.slice(1) : queryString
  ).split("&");
  for (let i = 0; i < pairs.length; i++) {
    const pair = pairs[i].split("=");
    query[decodeURIComponent(pair[0]).toLowerCase()] = decodeURIComponent(
      pair[1] || "",
    );
  }
  return query;
};

const queryParams = parseQueryString();

const getStringParam = (name, defaultValue) => {
  return queryParams[name.toLowerCase()] || defaultValue;
};

const getNumericQueryParam = (name, defaultValue) => {
  const value = parseFloat(getStringParam(name, defaultValue));
  return Number.isFinite(value) ? value : defaultValue;
};

const getElement = (id) => document.getElementById(id);

const copyToClipboard = async (text) => {
  if (navigator.clipboard?.writeText) {
    try {
      await navigator.clipboard.writeText(text);
      return true;
    } catch {
      // fall through
    }
  }

  const textarea = document.createElement("textarea");
  textarea.value = text;
  textarea.setAttribute("readonly", "");
  textarea.style.position = "fixed";
  textarea.style.opacity = "0";
  textarea.style.pointerEvents = "none";

  document.body.appendChild(textarea);
  textarea.select();
  textarea.setSelectionRange(0, text.length); // helps on iOS Safari

  try {
    return document.execCommand("copy");
  } catch {
    return false;
  } finally {
    document.body.removeChild(textarea);
  }
};

let map;
let visibleCells = []; // { h3id, polygons } objects

/**
 * Connects the toolbox and the map. After changing any of the fields below, call
 * refresh() to show the change.
 */
const app = {
  searchH3Id: "",
  gotoLatLon: "",
  currentH3Res: undefined,
  useIntegerFormat: !!getStringParam("useIntegerFormat"),
  showCellIds: !!getStringParam("showCellIds"),
  hoveredH3Id: null,
  selectedH3Id: null, // it was clicked or searched

  h3ToInteger: function (h3id) {
    return BigInt("0x" + h3id).toString();
  },

  integerToH3: function (intStr) {
    return BigInt(intStr).toString(16);
  },

  isIntegerFormat: function (str) {
    return /^\d+$/.test(str);
  },

  normalizeH3Input: function (input) {
    if (!input) return input;
    if (this.isIntegerFormat(input)) {
      return this.integerToH3(input);
    }
    return input;
  },

  computeAverageEdgeLengthInMeters: function (vertexLocations) {
    let totalLength = 0;
    const edgeCount = vertexLocations.length;
    for (let i = 0; i < edgeCount; i++) {
      const [fromLat, fromLng] = vertexLocations[i];
      // wrap around, to include the edge that closes the polygon
      const [toLat, toLng] = vertexLocations[(i + 1) % edgeCount];
      const edgeDistance = GeoUtils.getDistanceOnEarthInMeters(
        fromLat,
        fromLng,
        toLat,
        toLng,
      );
      totalLength += edgeDistance;
    }
    return totalLength / edgeCount;
  },

  refresh: function () {
    this.updateToolbox();
    map.scheduleRender();
  },

  /** Show the current values of the fields in the toolbox. */
  updateToolbox: function () {
    getElement("searchH3Id").value = this.searchH3Id;
    getElement("gotoLatLon").value = this.gotoLatLon;
    getElement("currentH3Res").textContent = this.currentH3Res;
    getElement("formatString").checked = !this.useIntegerFormat;
    getElement("formatInteger").checked = this.useIntegerFormat;
    getElement("showCellIds").checked = this.showCellIds;

    const info = this.getHoveredCellInfo();
    getElement("cellIdStr").textContent = info?.h3id ?? "–";
    getElement("cellIdInt").textContent = info?.h3idInt ?? "–";
    getElement("averageEdgeLength").textContent =
      info?.averageEdgeLength ?? "–";
    getElement("cellArea").textContent = info?.cellArea ?? "–";
  },

  /** Update the fields when the user changes something in the toolbox. */
  listenToToolbox: function () {
    const listen = (id, eventName, handler) =>
      getElement(id).addEventListener(eventName, handler);

    listen("searchH3Id", "input", (event) => {
      this.searchH3Id = event.target.value;
    });
    listen("gotoLatLon", "input", (event) => {
      this.gotoLatLon = event.target.value;
    });
    listen("find", "submit", (event) => {
      event.preventDefault(); // it would reload the page
      this.findH3();
    });
    listen("goto", "submit", (event) => {
      event.preventDefault();
      this.gotoLocation();
    });
    listen("formatString", "change", () => {
      this.useIntegerFormat = false;
    });
    listen("formatInteger", "change", () => {
      this.useIntegerFormat = true;
    });
    listen("showCellIds", "change", (event) => {
      this.showCellIds = event.target.checked;
      this.refresh();
    });
  },

  /** What the toolbox shows about the cell under the mouse. */
  getHoveredCellInfo: function () {
    const h3id = this.hoveredH3Id;
    if (!h3id) return null;
    const averageEdgeLength = this.computeAverageEdgeLengthInMeters(
      h3.cellToBoundary(h3id),
    );
    return {
      h3id,
      h3idInt: this.h3ToInteger(h3id),
      averageEdgeLength: averageEdgeLength.toLocaleString(),
      cellArea: h3.cellArea(h3id, "m2").toLocaleString(),
    };
  },

  updateVisibleCells: function () {
    this.currentH3Res = getH3ResForMapZoom(map.zoom);
    this.hoveredH3Id = null; // onHover follows, if the mouse is over the map
    this.updateToolbox(); // the map is about to be drawn anyway

    visibleCells = getCellsInBounds(map.getBounds(), this.currentH3Res).map(
      (h3id) => ({
        h3id,
        polygons: getCellPolygons(h3id),
      }),
    );
  },

  drawCells: function () {
    for (const { polygons } of visibleCells) {
      for (const polygon of polygons) {
        map.drawPolygon(polygon, CELL_STYLE);
      }
    }
    // even if it's not one of the visibleCells, as it can have another
    // resolution
    if (this.selectedH3Id) {
      this.drawCell(this.selectedH3Id, SELECTED_CELL_STYLE);
    }
    this.drawHighlight();
    if (!this.showCellIds) return;
    for (const { h3id, polygons } of visibleCells) {
      for (const polygon of polygons) {
        map.drawLabel(h3id, polygon);
      }
    }
  },

  drawCell: function (h3id, style) {
    for (const polygon of getCellPolygons(h3id)) {
      map.drawPolygon(polygon, style);
    }
  },

  /**
   * The cell under the mouse or, if there is none, the selected one (unless
   * it has another resolution than the cells on the map).
   */
  getHighlightedCell: function () {
    if (this.hoveredH3Id) return this.hoveredH3Id;
    const isSelectedOnMap = visibleCells.some(
      ({ h3id }) => h3id === this.selectedH3Id,
    );
    return isSelectedOnMap ? this.selectedH3Id : null;
  },

  /**
   * Highlight a cell and the outline of its parent. If the cell is hovered,
   * also highlight its siblings (the cells with the same parent).
   */
  drawHighlight: function () {
    const highlighted = this.getHighlightedCell();
    if (!highlighted) return;

    // the selected cell already stands out, by having its own color
    if (highlighted !== this.selectedH3Id) {
      this.drawCell(highlighted, HIGHLIGHTED_CELL_STYLE);
    }

    const resolution = h3.getResolution(highlighted);
    if (resolution === 0) return; // there is no parent

    const parent = h3.cellToParent(highlighted, resolution - 1);
    if (this.hoveredH3Id) {
      for (const sibling of h3.cellToChildren(parent, resolution)) {
        if (sibling !== highlighted && sibling !== this.selectedH3Id) {
          this.drawCell(sibling, SIBLING_CELL_STYLE);
        }
      }
    }
    this.drawCell(parent, PARENT_CELL_STYLE);
  },

  onMapHover: function (location) {
    const h3id = location
      ? h3.latLngToCell(location.lat, location.lng, this.currentH3Res)
      : null;
    if (h3id === this.hoveredH3Id) return;
    this.hoveredH3Id = h3id;
    this.refresh();
  },

  onMapClick: function (location) {
    this.onMapHover(location); // touch screens have no hover
    const { h3id, h3idInt } = this.getHoveredCellInfo();
    this.selectedH3Id = h3id;
    this.searchH3Id = h3id;
    this.refresh();
    copyToClipboard(this.useIntegerFormat ? h3idInt : h3id);
  },

  gotoLocation: function () {
    const [lat, lon] = (this.gotoLatLon || "").split(",").map(Number);
    if (
      Number.isFinite(lat) &&
      Number.isFinite(lon) &&
      lat <= 90 &&
      lat >= -90 &&
      lon <= 180 &&
      lon >= -180
    ) {
      map.setView({ lat, lng: lon });
    }
  },

  findH3: function () {
    const normalizedId = this.normalizeH3Input(this.searchH3Id);
    if (!h3.isValidCell(normalizedId)) {
      return;
    }
    this.searchH3Id = normalizedId;
    this.selectedH3Id = normalizedId;
    this.refresh();

    const [lat, lng] = h3.cellToLatLng(normalizedId);
    const zoom = H3_RES_TO_ZOOM_CORRESPONDENCE[h3.getResolution(normalizedId)];
    map.setView({ lat, lng, zoom });
  },

  start: function () {
    this.listenToToolbox();

    map = new MapView(getElement("mapid"), {
      tileUrl: (z, x, y) => `https://tile.openstreetmap.org/${z}/${x}/${y}.png`,
      attribution:
        '&copy; <a href="https://openstreetmap.org/copyright">OpenStreetMap contributors</a>',
      minZoom: MIN_ZOOM,
      maxZoom: MAX_ZOOM,
      maxTileZoom: 19,
    });
    map.onViewChange = () => this.updateVisibleCells();
    map.onDraw = () => this.drawCells();
    map.onHover = (location) => this.onMapHover(location);
    map.onClick = (location) => this.onMapClick(location);

    map.setView({
      lat: getNumericQueryParam("lat", 0),
      lng: getNumericQueryParam("lng", 0),
      zoom: getNumericQueryParam("zoom", 5),
    });

    const h3 = getStringParam("h3");

    if (h3) {
      this.searchH3Id = h3;
      this.findH3();
    }
  },
};

app.start();
