import { SELGE_PER_PIXEL, analyzeRegionGeometry } from './lib/geometry.js';

const MAP_WIDTH = 2800;
const MAP_HEIGHT = 1744;
const SVG_NS = 'http://www.w3.org/2000/svg';
const MOBILE_BREAKPOINT = 900;
const DRAG_THRESHOLD_PX = 6;
const REDUCED_MOTION = window.matchMedia('(prefers-reduced-motion: reduce)');

/**
 * Custom responsive pan/zoom controller for a 2800×1744 map stage.
 * Supports mouse drag + inertia, wheel/trackpad zoom, pinch-to-zoom,
 * double-click/double-tap zoom, clamped bounds, and safe-rect region framing.
 */
class AtlasViewport {
    constructor(viewportEl, stageEl, { onTransformChange, onFirstInteract, onBackgroundTap, onDragStart } = {}) {
        this.viewportEl = viewportEl;
        this.stageEl = stageEl;
        this.onTransformChange = onTransformChange || (() => {});
        this.onFirstInteract = onFirstInteract || (() => {});
        this.onBackgroundTap = onBackgroundTap || (() => {});
        this.onDragStart = onDragStart || (() => {});

        this.x = 0;
        this.y = 0;
        this.scale = 1;
        this.minScale = 0.25;
        this.maxScale = 4;

        this.activePointers = new Map();
        this.dragState = null;
        this.pinchState = null;
        this.animFrame = null;
        this.inertiaFrame = null;
        this.lastTapTime = 0;
        this.lastTapPoint = null;

        this._bindEvents();
        this.recomputeBounds({ refit: true });
    }

    isMobileLayout() {
        return window.innerWidth <= MOBILE_BREAKPOINT;
    }

    getViewportSize() {
        const rect = this.viewportEl.getBoundingClientRect();
        return {
            width: rect.width || window.innerWidth,
            height: rect.height || window.innerHeight,
            left: rect.left,
            top: rect.top
        };
    }

    recomputeBounds({ refit = false } = {}) {
        const { width, height } = this.getViewportSize();
        const fitScale = Math.min(width / MAP_WIDTH, height / MAP_HEIGHT);
        // Cap max zoom around the ~500 selge scale bar threshold (~0.79-0.95)
        const fiveHundredSelgeCap = (54 * SELGE_PER_PIXEL / 500) * 1.2;

        this.minScale = Math.max(0.12, fitScale * 0.88);
        this.maxScale = Math.max(fiveHundredSelgeCap, fitScale * 1.85);

        if (refit) {
            this.fitToScreen({ immediate: true });
        } else {
            this.scale = this._clamp(this.scale, this.minScale, this.maxScale);
            this._clampTranslation();
            this._applyTransform();
        }
    }

    fitToScreen({ immediate = false, duration = 400 } = {}) {
        const { width, height } = this.getViewportSize();
        const padX = this.isMobileLayout() ? 16 : 48;
        const padY = this.isMobileLayout() ? 32 : 48;
        const fitScale = Math.min(
            (width - padX) / MAP_WIDTH,
            (height - padY) / MAP_HEIGHT
        );
        const targetScale = this._clamp(fitScale, this.minScale, this.maxScale);
        const targetX = (width - MAP_WIDTH * targetScale) / 2;
        const targetY = (height - MAP_HEIGHT * targetScale) / 2;

        if (immediate || REDUCED_MOTION.matches) {
            this._cancelAnimations();
            this.scale = targetScale;
            this.x = targetX;
            this.y = targetY;
            this._applyTransform();
            return;
        }
        this.animateTo(targetX, targetY, targetScale, duration);
    }

    /**
     * Smoothly frames a region's bounding box inside the unobstructed viewport area
     * (accounting for the HUD, desktop right drawer, or mobile bottom sheet).
     */
    flyToBounds(bounds, { immediate = false, drawerOpen = false, drawerHeight = 0, hudBottom = 0 } = {}) {
        if (!bounds) return;

        const { width, height } = this.getViewportSize();
        const mobile = this.isMobileLayout();

        let safeLeft = mobile ? 10 : 400;
        let safeRight = width - (mobile ? 10 : 32);
        let safeTop = mobile ? Math.max(126, hudBottom + 8) : 28;
        let safeBottom = height - (mobile ? 56 : 28);

        if (drawerOpen) {
            if (mobile) {
                const sheetH = drawerHeight > 0 ? drawerHeight : height * 0.5;
                safeBottom = Math.max(safeTop + 150, height - sheetH - 10);
            } else {
                const drawerWidth = Math.min(440, width * 0.36);
                safeRight = Math.max(safeLeft + 180, width - drawerWidth - 36);
            }
        }

        const safeWidth = Math.max(180, safeRight - safeLeft);
        const safeHeight = Math.max(150, safeBottom - safeTop);

        const padFactorX = mobile ? 1.15 : 1.38;
        const padFactorY = mobile ? 1.18 : 1.38;
        const paddedW = Math.max(bounds.width * padFactorX, mobile ? 210 : 360);
        const paddedH = Math.max(bounds.height * padFactorY, mobile ? 150 : 260);
        const targetScale = this._clamp(
            Math.min(safeWidth / paddedW, safeHeight / paddedH),
            this.minScale,
            this.maxScale
        );

        const regionCenterX = (bounds.minX + bounds.maxX) / 2;
        const regionCenterY = (bounds.minY + bounds.maxY) / 2;
        const safeCenterX = safeLeft + safeWidth / 2;
        const safeCenterY = safeTop + safeHeight / 2;

        const targetX = safeCenterX - regionCenterX * targetScale;
        const targetY = safeCenterY - regionCenterY * targetScale;

        const clamped = this._getClampedTranslation(targetX, targetY, targetScale);

        if (immediate || REDUCED_MOTION.matches) {
            this._cancelAnimations();
            this.scale = targetScale;
            this.x = clamped.x;
            this.y = clamped.y;
            this._applyTransform();
            return;
        }

        this.animateTo(clamped.x, clamped.y, targetScale, 440);
    }

    zoomBy(factor, clientX = null, clientY = null, { animate = false } = {}) {
        const { width, height, left, top } = this.getViewportSize();
        const cx = clientX !== null ? clientX - left : width / 2;
        const cy = clientY !== null ? clientY - top : height / 2;

        const targetScale = this._clamp(this.scale * factor, this.minScale, this.maxScale);
        if (Math.abs(targetScale - this.scale) < 1e-4) return;

        const mapX = (cx - this.x) / this.scale;
        const mapY = (cy - this.y) / this.scale;

        const targetX = cx - mapX * targetScale;
        const targetY = cy - mapY * targetScale;
        const clamped = this._getClampedTranslation(targetX, targetY, targetScale);

        if (animate && !REDUCED_MOTION.matches) {
            this.animateTo(clamped.x, clamped.y, targetScale, 220);
        } else {
            this._cancelAnimations();
            this.scale = targetScale;
            this.x = clamped.x;
            this.y = clamped.y;
            this._applyTransform();
        }
    }

    animateTo(targetX, targetY, targetScale, duration = 400) {
        this._cancelAnimations();
        const startX = this.x;
        const startY = this.y;
        const startScale = this.scale;
        const startTime = performance.now();

        const step = (now) => {
            const t = Math.min(1, (now - startTime) / duration);
            const eased = 1 - Math.pow(1 - t, 3);

            this.scale = startScale + (targetScale - startScale) * eased;
            this.x = startX + (targetX - startX) * eased;
            this.y = startY + (targetY - startY) * eased;
            this._clampTranslation();
            this._applyTransform();

            if (t < 1) {
                this.animFrame = requestAnimationFrame(step);
            } else {
                this.animFrame = null;
            }
        };

        this.animFrame = requestAnimationFrame(step);
    }

    _cancelAnimations() {
        if (this.animFrame) {
            cancelAnimationFrame(this.animFrame);
            this.animFrame = null;
        }
        if (this.inertiaFrame) {
            cancelAnimationFrame(this.inertiaFrame);
            this.inertiaFrame = null;
        }
    }

    _clamp(val, min, max) {
        return Math.min(max, Math.max(min, val));
    }

    _getClampedTranslation(x, y, scale) {
        const { width, height } = this.getViewportSize();
        const mapW = MAP_WIDTH * scale;
        const mapH = MAP_HEIGHT * scale;

        const marginX = Math.max(140, width * 0.25);
        const marginY = Math.max(120, height * 0.25);

        const minX = Math.min(marginX - mapW, width - mapW - 24);
        const maxX = Math.max(width - marginX, 24);
        const minY = Math.min(marginY - mapH, height - mapH - 24);
        const maxY = Math.max(height - marginY, 24);

        return {
            x: this._clamp(x, minX, maxX),
            y: this._clamp(y, minY, maxY)
        };
    }

    _clampTranslation() {
        const clamped = this._getClampedTranslation(this.x, this.y, this.scale);
        this.x = clamped.x;
        this.y = clamped.y;
    }

    _applyTransform() {
        this.stageEl.style.transform = `translate3d(${this.x.toFixed(2)}px, ${this.y.toFixed(2)}px, 0) scale(${this.scale.toFixed(5)})`;
        this.onTransformChange({ x: this.x, y: this.y, scale: this.scale });
    }

    _bindEvents() {
        this.viewportEl.addEventListener('wheel', (e) => {
            e.preventDefault();
            this.onFirstInteract();

            let deltaY = e.deltaY;
            if (e.deltaMode === 1) deltaY *= 18;
            else if (e.deltaMode === 2) deltaY *= 320;

            const sensitivity = e.ctrlKey ? 0.0085 : 0.0022;
            const factor = Math.exp(-deltaY * sensitivity);
            this.zoomBy(factor, e.clientX, e.clientY);
        }, { passive: false });

        this.viewportEl.addEventListener('pointerdown', (e) => {
            if (e.button !== 0 && e.pointerType === 'mouse') return;

            this._cancelAnimations();
            this.onDragStart();
            this.activePointers.set(e.pointerId, { x: e.clientX, y: e.clientY });

            if (this.activePointers.size === 1) {
                this.dragState = {
                    pointerId: e.pointerId,
                    startX: e.clientX,
                    startY: e.clientY,
                    lastX: e.clientX,
                    lastY: e.clientY,
                    lastTime: performance.now(),
                    vx: 0,
                    vy: 0,
                    moved: false,
                    target: e.target
                };
                this.pinchState = null;
            } else if (this.activePointers.size === 2) {
                const pts = [...this.activePointers.values()];
                this.dragState = null;
                this.viewportEl.classList.add('is-dragging');
                this.pinchState = {
                    dist: Math.hypot(pts[1].x - pts[0].x, pts[1].y - pts[0].y),
                    midX: (pts[0].x + pts[1].x) / 2,
                    midY: (pts[0].y + pts[1].y) / 2
                };
            }
        });

        window.addEventListener('pointermove', (e) => {
            if (!this.activePointers.has(e.pointerId)) return;
            this.activePointers.set(e.pointerId, { x: e.clientX, y: e.clientY });

            if (this.activePointers.size === 2 && this.pinchState) {
                const pts = [...this.activePointers.values()];
                const newDist = Math.hypot(pts[1].x - pts[0].x, pts[1].y - pts[0].y);
                const newMidX = (pts[0].x + pts[1].x) / 2;
                const newMidY = (pts[0].y + pts[1].y) / 2;

                this.x += newMidX - this.pinchState.midX;
                this.y += newMidY - this.pinchState.midY;

                if (this.pinchState.dist > 8 && newDist > 8) {
                    const factor = newDist / this.pinchState.dist;
                    this.zoomBy(factor, newMidX, newMidY);
                } else {
                    this._clampTranslation();
                    this._applyTransform();
                }

                this.pinchState = { dist: newDist, midX: newMidX, midY: newMidY };
                this.onFirstInteract();
                return;
            }

            if (this.dragState && this.dragState.pointerId === e.pointerId) {
                const dxTotal = e.clientX - this.dragState.startX;
                const dyTotal = e.clientY - this.dragState.startY;
                if (!this.dragState.moved && Math.hypot(dxTotal, dyTotal) >= DRAG_THRESHOLD_PX) {
                    this.dragState.moved = true;
                    this.viewportEl.classList.add('is-dragging');
                    this.onFirstInteract();
                }

                if (this.dragState.moved) {
                    const now = performance.now();
                    const dt = Math.max(4, now - this.dragState.lastTime);
                    const dx = e.clientX - this.dragState.lastX;
                    const dy = e.clientY - this.dragState.lastY;

                    this.x += dx;
                    this.y += dy;
                    this._clampTranslation();
                    this._applyTransform();

                    this.dragState.vx = 0.65 * (dx / dt) + 0.35 * this.dragState.vx;
                    this.dragState.vy = 0.65 * (dy / dt) + 0.35 * this.dragState.vy;
                    this.dragState.lastX = e.clientX;
                    this.dragState.lastY = e.clientY;
                    this.dragState.lastTime = now;
                }
            }
        });

        const endPointer = (e) => {
            if (!this.activePointers.has(e.pointerId)) return;
            this.activePointers.delete(e.pointerId);

            if (this.activePointers.size < 2) {
                this.pinchState = null;
            }

            if (this.dragState && this.dragState.pointerId === e.pointerId) {
                const drag = this.dragState;
                this.dragState = null;
                this.viewportEl.classList.remove('is-dragging');

                if (drag.moved) {
                    this._startInertia(drag.vx, drag.vy);
                } else if (e.type === 'pointerup') {
                    this._handleTap(e, drag.target);
                }
            } else if (this.activePointers.size === 0) {
                this.viewportEl.classList.remove('is-dragging');
            }
        };

        window.addEventListener('pointerup', endPointer);
        window.addEventListener('pointercancel', endPointer);

        if (typeof ResizeObserver !== 'undefined') {
            const observer = new ResizeObserver(() => this.recomputeBounds());
            observer.observe(this.viewportEl);
        } else {
            window.addEventListener('resize', () => this.recomputeBounds());
        }
    }

    _handleTap(e, downTarget) {
        this.onFirstInteract();
        const regionPath = downTarget?.closest?.('.region-path');

        if (regionPath) {
            regionPath.dispatchEvent(new CustomEvent('atlas:select', { bubbles: true }));
            return;
        }

        const now = performance.now();
        if (
            this.lastTapPoint &&
            now - this.lastTapTime < 300 &&
            Math.hypot(e.clientX - this.lastTapPoint.x, e.clientY - this.lastTapPoint.y) < 32
        ) {
            this.lastTapTime = 0;
            this.lastTapPoint = null;
            this.zoomBy(1.7, e.clientX, e.clientY, { animate: true });
            return;
        }

        this.lastTapTime = now;
        this.lastTapPoint = { x: e.clientX, y: e.clientY };
        this.onBackgroundTap();
    }

    _startInertia(vx, vy) {
        if (REDUCED_MOTION.matches) return;
        const speed = Math.hypot(vx, vy);
        if (speed < 0.12) return;

        let curVx = vx * 16;
        let curVy = vy * 16;

        const step = () => {
            curVx *= 0.91;
            curVy *= 0.91;

            if (Math.hypot(curVx, curVy) < 0.35) {
                this.inertiaFrame = null;
                return;
            }

            this.x += curVx;
            this.y += curVy;
            this._clampTranslation();
            this._applyTransform();
            this.inertiaFrame = requestAnimationFrame(step);
        };

        this.inertiaFrame = requestAnimationFrame(step);
    }
}

// =================================================================
// Utility Helpers
// =================================================================

function hexToRgba(hex, alpha = 1) {
    if (!hex || typeof hex !== 'string') return `rgba(233, 213, 161, ${alpha})`;
    const clean = hex.replace(/^#/, '');
    if (clean.length !== 6) return `rgba(233, 213, 161, ${alpha})`;
    const bigint = parseInt(clean, 16);
    const r = (bigint >> 16) & 255;
    const g = (bigint >> 8) & 255;
    const b = bigint & 255;
    return `rgba(${r}, ${g}, ${b}, ${alpha})`;
}

function relativeLuminance(r, g, b) {
    const toLinear = (c) => {
        const s = c / 255;
        return s <= 0.03928 ? s / 12.92 : Math.pow((s + 0.055) / 1.055, 2.4);
    };
    return 0.2126 * toLinear(r) + 0.7152 * toLinear(g) + 0.0722 * toLinear(b);
}

function getReadableAccent(hex) {
    if (!hex || typeof hex !== 'string') return '#e9d5a1';
    const clean = hex.replace(/^#/, '');
    if (clean.length !== 6) return '#e9d5a1';
    let r = parseInt(clean.slice(0, 2), 16);
    let g = parseInt(clean.slice(2, 4), 16);
    let b = parseInt(clean.slice(4, 6), 16);

    // Ensure at least ~5.0:1 WCAG contrast against dark drawer surface (#141a24, L ≈ 0.011)
    const bgL = 0.011;
    const minFgL = 5.0 * (bgL + 0.05) - 0.05;
    if (relativeLuminance(r, g, b) < minFgL) {
        for (let step = 1; step <= 20; step++) {
            const t = step / 20;
            const lr = Math.round(r + (245 - r) * t);
            const lg = Math.round(g + (245 - g) * t);
            const lb = Math.round(b + (245 - b) * t);
            if (relativeLuminance(lr, lg, lb) >= minFgL) {
                return `rgb(${lr}, ${lg}, ${lb})`;
            }
        }
    }
    return hex;
}

function formatCapital(capital) {
    if (!capital || capital === 'N/A') {
        return 'No fixed capital';
    }
    return capital;
}

async function copyTextToClipboard(text) {
    if (navigator.clipboard?.writeText) {
        try {
            await navigator.clipboard.writeText(text);
            return true;
        } catch {
            // Fall through to legacy execCommand fallback
        }
    }
    try {
        const ta = document.createElement('textarea');
        ta.value = text;
        ta.setAttribute('readonly', '');
        ta.style.position = 'fixed';
        ta.style.opacity = '0';
        ta.style.pointerEvents = 'none';
        document.body.appendChild(ta);
        ta.select();
        const ok = document.execCommand('copy');
        ta.remove();
        return ok;
    } catch {
        return false;
    }
}

function getGameReleaseYear(game) {
    const dateStr = game.releasesEN?.[0]?.date || game.releasesJP?.[0]?.date || '';
    const match = dateStr.match(/\b(20\d{2})\b/);
    return match ? match[1] : '';
}

// =================================================================
// Application State & Initialization
// =================================================================

document.addEventListener('DOMContentLoaded', () => {
    initAtlasApp();
});

async function initAtlasApp() {
    const appEl = document.getElementById('map-app');
    const viewportEl = document.getElementById('map-viewport');
    const stageEl = document.getElementById('map-stage');
    const maskShapesEl = document.getElementById('regions-mask-shapes');
    const pathsLayerEl = document.getElementById('region-paths-layer');
    const tooltipEl = document.getElementById('map-tooltip');
    const tooltipNameEl = tooltipEl.querySelector('.map-tooltip-name');
    const tooltipMetaEl = tooltipEl.querySelector('.map-tooltip-meta');
    const hintEl = document.getElementById('map-hint');

    const searchInput = document.getElementById('region-search');
    const searchClearBtn = document.getElementById('search-clear-btn');
    const searchKbdEl = document.getElementById('search-shortcut-kbd');
    const searchResultsEl = document.getElementById('search-results');
    const typeFiltersEl = document.getElementById('type-filters');
    const countBadgeEl = document.getElementById('region-count-badge');

    const scaleBarLineEl = document.getElementById('scale-bar-line');
    const scaleBarLabelEl = document.getElementById('scale-bar-label');

    const hudEl = document.getElementById('atlas-hud');
    const drawerEl = document.getElementById('region-drawer');
    const drawerHandleEl = document.getElementById('drawer-handle');
    const drawerHeaderEl = document.getElementById('drawer-header');
    const drawerBodyEl = document.getElementById('drawer-body');

    const zoomInBtn = document.getElementById('zoom-in-btn');
    const zoomOutBtn = document.getElementById('zoom-out-btn');
    const zoomResetBtn = document.getElementById('zoom-reset-btn');
    const liveEl = document.getElementById('atlas-live');

    let regions = [];
    let gamesById = new Map();
    const pathElsById = new Map();

    const state = {
        selectedId: null,
        hoveredId: null,
        typeFilter: 'all',
        highlightedSearchIndex: -1,
        currentSearchMatches: [],
        lastTriggerEl: null
    };

    const announce = (message) => {
        if (!liveEl) return;
        liveEl.textContent = '';
        requestAnimationFrame(() => {
            liveEl.textContent = message;
        });
    };

    if (hintEl && window.matchMedia('(pointer: coarse)').matches) {
        hintEl.textContent = 'Tap any territory · Pinch or drag to explore';
    }

    const dismissHint = () => {
        if (hintEl && !hintEl.classList.contains('is-hidden') && !hintEl.classList.contains('is-error')) {
            hintEl.classList.add('is-hidden');
        }
    };

    const hintTimer = setTimeout(dismissHint, 8500);

    const updateScaleBar = (scale) => {
        const selgePerScreenPx = SELGE_PER_PIXEL / scale;
        const niceSteps = [100, 200, 500, 1000, 2000, 5000, 10000];
        const compact = window.innerWidth <= MOBILE_BREAKPOINT;
        const minTargetPx = compact ? 36 : 54;
        const maxTargetPx = compact ? 72 : 132;
        let chosenSelge = 1000;
        for (const step of niceSteps) {
            const px = step / selgePerScreenPx;
            if (px >= minTargetPx && px <= maxTargetPx) {
                chosenSelge = step;
                break;
            }
            if (px < minTargetPx) chosenSelge = step;
        }
        const barWidthPx = Math.max(compact ? 32 : 44, Math.min(compact ? 78 : 140, Math.round(chosenSelge / selgePerScreenPx)));
        scaleBarLineEl.style.width = `${barWidthPx}px`;
        scaleBarLabelEl.textContent = `${chosenSelge.toLocaleString('en-US')} selge`;
    };

    let viewport = null;
    const updateZoomButtons = (scale) => {
        if (!viewport) return;
        zoomInBtn.disabled = scale >= viewport.maxScale - 1e-4;
        zoomOutBtn.disabled = scale <= viewport.minScale + 1e-4;
    };

    viewport = new AtlasViewport(viewportEl, stageEl, {
        onTransformChange: ({ scale }) => {
            updateScaleBar(scale);
            updateZoomButtons(scale);
        },
        onFirstInteract: dismissHint,
        onDragStart: () => {
            hideTooltip();
            if (!searchResultsEl.hidden) {
                closeSearchDropdown();
            }
        },
        onBackgroundTap: () => {
            if (state.selectedId) {
                selectRegion(null, { updateHash: true });
            }
        }
    });
    updateZoomButtons(viewport.scale);

    // Load data
    try {
        const [regionsRaw, gamesRaw] = await Promise.all([
            fetch('src/data/regions.json').then(r => r.ok ? r.json() : Promise.reject(r.status)),
            fetch('src/data/games.json').then(r => r.ok ? r.json() : Promise.reject(r.status))
        ]);

        gamesById = new Map(gamesRaw.map(g => [g.id, g]));

        regions = regionsRaw.map(region => {
            const geometry = analyzeRegionGeometry(region);
            const primaryGames = (region.games || []).map(id => gamesById.get(id)).filter(Boolean);
            const featuredGames = (region.featuredIn || []).map(id => gamesById.get(id)).filter(Boolean);
            const allGames = [...primaryGames, ...featuredGames];
            const arcs = new Set(allGames.map(g => g.arc).filter(Boolean));

            return {
                ...region,
                geometry,
                formattedArea: geometry.formattedArea,
                primaryGames,
                featuredGames,
                allGames,
                arcs
            };
        });
    } catch (err) {
        console.error('Failed to load atlas data:', err);
        clearTimeout(hintTimer);
        appEl.classList.remove('is-loading');
        if (hintEl) {
            hintEl.classList.remove('is-hidden');
            hintEl.classList.add('is-error');
            hintEl.replaceChildren('Unable to load map data. ');
            const reloadBtn = document.createElement('button');
            reloadBtn.type = 'button';
            reloadBtn.textContent = 'Reload';
            reloadBtn.style.cssText = 'margin-left:6px;padding:2px 8px;border-radius:999px;border:1px solid currentColor;background:transparent;color:inherit;font:inherit;cursor:pointer;';
            reloadBtn.addEventListener('click', () => window.location.reload());
            hintEl.appendChild(reloadBtn);
        }
        return;
    }

    appEl.classList.remove('is-loading');

    // Render SVG territory paths
    for (const region of regions) {
        const path = document.createElementNS(SVG_NS, 'path');
        path.setAttribute('d', region.svgPathData);
        path.setAttribute('class', 'region-path');
        path.setAttribute('tabindex', '0');
        path.setAttribute('role', 'button');
        path.setAttribute('aria-label', `${region.name} — ${region.government}`);
        path.dataset.regionId = region.id;

        path.style.setProperty('--region-fill', hexToRgba(region.baseColor, 0.28));
        path.style.setProperty('--region-fill-subtle', hexToRgba(region.baseColor, 0.14));
        path.style.setProperty('--region-fill-active', hexToRgba(region.baseColor, 0.36));

        path.addEventListener('atlas:select', () => {
            if (state.selectedId === region.id) {
                selectRegion(null, { updateHash: true });
            } else {
                selectRegion(region.id, { flyTo: true, updateHash: true });
            }
        });

        path.addEventListener('keydown', (e) => {
            if (e.key === 'Enter' || e.key === ' ') {
                e.preventDefault();
                dismissHint();
                selectRegion(region.id, { flyTo: true, updateHash: true, focusDrawer: true, triggerEl: path });
            }
        });

        path.addEventListener('pointerenter', (e) => {
            if (e.pointerType !== 'mouse') return;
            state.hoveredId = region.id;
            updateMapVisualState();
            showTooltip(region, e.clientX, e.clientY);
        });

        path.addEventListener('pointermove', (e) => {
            if (e.pointerType !== 'mouse' || state.hoveredId !== region.id) return;
            positionTooltip(e.clientX, e.clientY);
        });

        path.addEventListener('pointerleave', () => {
            if (state.hoveredId === region.id) {
                state.hoveredId = null;
                updateMapVisualState();
                hideTooltip();
            }
        });

        pathsLayerEl.appendChild(path);
        pathElsById.set(region.id, path);
    }

    // --- Tooltip Helpers ---
    function showTooltip(region, clientX, clientY) {
        if (window.innerWidth <= MOBILE_BREAKPOINT) return;
        tooltipNameEl.textContent = region.name;
        tooltipMetaEl.textContent = `${region.government} · ${formatCapital(region.capital)}`;
        tooltipEl.hidden = false;
        positionTooltip(clientX, clientY);
    }

    function positionTooltip(clientX, clientY) {
        const offset = 16;
        const rect = tooltipEl.getBoundingClientRect();
        let x = clientX + offset;
        let y = clientY + offset;
        if (x + rect.width > window.innerWidth - 12) {
            x = clientX - rect.width - offset;
        }
        if (y + rect.height > window.innerHeight - 12) {
            y = clientY - rect.height - offset;
        }
        tooltipEl.style.transform = `translate3d(${Math.max(8, x)}px, ${Math.max(8, y)}px, 0)`;
    }

    function hideTooltip() {
        tooltipEl.hidden = true;
    }

    // --- Filtering & Mask Highlighting ---
    function isFilterActive() {
        return state.typeFilter !== 'all';
    }

    function regionMatchesFilter(region) {
        if (state.typeFilter !== 'all' && region.regionType !== state.typeFilter) {
            return false;
        }
        return true;
    }

    function updateMapVisualState() {
        const filtered = isFilterActive();
        const hasEmphasis = Boolean(state.selectedId || state.hoveredId || filtered);
        viewportEl.classList.toggle('has-emphasis', hasEmphasis);

        const matchingRegions = regions.filter(regionMatchesFilter);
        countBadgeEl.textContent = filtered
            ? `${matchingRegions.length} of ${regions.length} matching`
            : `${regions.length} territories`;

        maskShapesEl.replaceChildren();
        for (const region of regions) {
            const pathEl = pathElsById.get(region.id);
            const matches = regionMatchesFilter(region);
            const isSelected = state.selectedId === region.id;
            const isHovered = state.hoveredId === region.id;

            pathEl.classList.toggle('is-selected', isSelected);
            pathEl.classList.toggle('is-filtered-match', filtered && matches);
            pathEl.classList.toggle('is-dimmed', filtered && !matches && !isSelected);

            let shouldIlluminate = false;
            if (filtered) {
                shouldIlluminate = matches || isSelected || isHovered;
            } else if (state.selectedId) {
                shouldIlluminate = isSelected || isHovered;
            } else {
                shouldIlluminate = true;
            }

            if (shouldIlluminate) {
                const maskPath = document.createElementNS(SVG_NS, 'path');
                maskPath.setAttribute('d', region.svgPathData);
                maskShapesEl.appendChild(maskPath);
            }
        }
    }

    // --- Region Selection & Unified Single-Screen Dossier ---
    function selectRegion(regionId, { flyTo = false, immediate = false, updateHash = false, focusDrawer = false, restoreFocus = false, triggerEl = null } = {}) {
        const prevSelectedId = state.selectedId;
        const region = regionId ? regions.find(r => r.id === regionId) : null;
        state.selectedId = region ? region.id : null;

        if (region) {
            state.lastTriggerEl = triggerEl || pathElsById.get(region.id) || null;
            renderDrawer(region);
            drawerEl.inert = false;
            drawerEl.style.transform = '';
            drawerEl.classList.add('is-open');
            drawerEl.setAttribute('aria-hidden', 'false');
            appEl.classList.add('drawer-open');

            if (flyTo && region.geometry.bounds) {
                viewport.flyToBounds(region.geometry.bounds, {
                    immediate,
                    drawerOpen: true,
                    drawerHeight: drawerEl.offsetHeight,
                    hudBottom: hudEl ? hudEl.getBoundingClientRect().bottom : 0
                });
            }
            if (updateHash) {
                const targetHash = `#${region.id}`;
                if (window.location.hash !== targetHash) {
                    history.pushState(null, '', targetHash);
                }
            }
            if (focusDrawer) {
                const heading = drawerHeaderEl.querySelector('.drawer-title');
                heading?.focus({ preventScroll: true });
            }
            announce(`Selected ${region.name}, ${region.government}.`);
        } else {
            drawerEl.classList.remove('is-open');
            drawerEl.classList.remove('is-dragging-sheet');
            drawerEl.style.transform = '';
            drawerEl.setAttribute('aria-hidden', 'true');
            drawerEl.inert = true;
            appEl.classList.remove('drawer-open');
            if (updateHash && window.location.hash) {
                history.pushState(null, '', window.location.pathname + window.location.search);
            }
            if (prevSelectedId) {
                announce('Closed region details.');
            }
            if (restoreFocus && state.lastTriggerEl?.isConnected) {
                state.lastTriggerEl.focus({ preventScroll: true });
            }
            state.lastTriggerEl = null;
        }

        updateMapVisualState();
    }

    function renderDrawer(region) {
        const accent = getReadableAccent(region.baseColor);
        drawerEl.style.setProperty('--region-accent', accent);

        const hasEmblem = Boolean(region.emblemAsset);
        drawerHeaderEl.style.gridTemplateColumns = hasEmblem ? '42px 1fr auto' : '1fr auto';
        drawerHeaderEl.replaceChildren();

        if (hasEmblem) {
            const emblem = document.createElement('img');
            emblem.src = `assets/logo/${region.emblemAsset}`;
            emblem.alt = `${region.name} Emblem`;
            emblem.className = 'drawer-emblem';
            drawerHeaderEl.appendChild(emblem);
        }

        const titleGroup = document.createElement('div');
        titleGroup.className = 'drawer-title-group';

        const typePill = document.createElement('span');
        typePill.className = 'drawer-type-pill';
        typePill.textContent = region.regionType === 'major' ? 'Major Nation' : 'Territory / State';

        const h2 = document.createElement('h2');
        h2.className = 'drawer-title';
        h2.tabIndex = -1;
        h2.textContent = region.name;

        const subtitle = document.createElement('p');
        subtitle.className = 'drawer-subtitle';
        subtitle.textContent = region.government || 'Sovereign Territory';

        titleGroup.append(typePill, h2, subtitle);
        drawerHeaderEl.appendChild(titleGroup);

        const actions = document.createElement('div');
        actions.className = 'drawer-actions';

        // Re-center on map button
        const centerBtn = document.createElement('button');
        centerBtn.type = 'button';
        centerBtn.className = 'drawer-icon-btn';
        centerBtn.title = 'Center territory in view';
        centerBtn.setAttribute('aria-label', 'Center territory in view');
        centerBtn.innerHTML = `<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" aria-hidden="true"><circle cx="12" cy="12" r="3"></circle><path d="M12 2v4M12 18v4M2 12h4M18 12h4"></path></svg>`;
        centerBtn.addEventListener('click', () => {
            if (region.geometry.bounds) {
                viewport.flyToBounds(region.geometry.bounds, {
                    drawerOpen: true,
                    drawerHeight: drawerEl.offsetHeight,
                    hudBottom: hudEl ? hudEl.getBoundingClientRect().bottom : 0
                });
            }
        });
        actions.appendChild(centerBtn);

        // Copy direct hash link button
        const copyBtn = document.createElement('button');
        copyBtn.type = 'button';
        copyBtn.className = 'drawer-icon-btn';
        copyBtn.title = `Copy link (#${region.id})`;
        copyBtn.setAttribute('aria-label', 'Copy direct link to this region');
        const linkIconSvg = `<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" aria-hidden="true"><path d="M10 13a5 5 0 0 0 7.54.54l3-3a5 5 0 0 0-7.07-7.07l-1.72 1.71"></path><path d="M14 11a5 5 0 0 0-7.54-.54l-3 3a5 5 0 0 0 7.07 7.07l1.71-1.71"></path></svg>`;
        const checkIconSvg = `<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.2" aria-hidden="true"><path d="M20 6L9 17l-5-5"></path></svg>`;
        copyBtn.innerHTML = linkIconSvg;
        copyBtn.addEventListener('click', async () => {
            const url = `${window.location.origin}${window.location.pathname}#${region.id}`;
            const copied = await copyTextToClipboard(url);
            if (copied) {
                copyBtn.classList.add('is-copied');
                copyBtn.innerHTML = checkIconSvg;
                copyBtn.title = 'Copied link!';
                announce(`Copied link to ${region.name}.`);
                setTimeout(() => {
                    copyBtn.classList.remove('is-copied');
                    copyBtn.innerHTML = linkIconSvg;
                    copyBtn.title = `Copy link (#${region.id})`;
                }, 1500);
            } else {
                window.location.hash = `#${region.id}`;
            }
        });
        actions.appendChild(copyBtn);

        if (region.falcomWikiUrl) {
            const wikiLink = document.createElement('a');
            wikiLink.href = region.falcomWikiUrl;
            wikiLink.target = '_blank';
            wikiLink.rel = 'noopener noreferrer';
            wikiLink.className = 'drawer-icon-btn drawer-wiki-link';
            wikiLink.title = 'View on Falcom Wiki';
            wikiLink.setAttribute('aria-label', `View ${region.name} on Falcom Wiki`);
            const wikiImg = document.createElement('img');
            wikiImg.src = 'assets/logo/falcom-wiki.png';
            wikiImg.alt = '';
            wikiImg.setAttribute('aria-hidden', 'true');
            wikiLink.appendChild(wikiImg);
            actions.appendChild(wikiLink);
        }

        const closeBtn = document.createElement('button');
        closeBtn.type = 'button';
        closeBtn.className = 'drawer-icon-btn drawer-close-btn';
        closeBtn.setAttribute('aria-label', 'Close region details');
        closeBtn.textContent = '×';
        closeBtn.addEventListener('click', (e) => {
            selectRegion(null, { updateHash: true, restoreFocus: e.detail === 0 });
        });
        actions.appendChild(closeBtn);

        drawerHeaderEl.appendChild(actions);

        // Unified One-Screen Body
        drawerBodyEl.replaceChildren();

        // 1. Metadata Strip
        const statsGrid = document.createElement('div');
        statsGrid.className = 'drawer-stats-grid';
        statsGrid.innerHTML = `
            <div class="drawer-stat-card">
                <span class="drawer-stat-label">Capital</span>
                <span class="drawer-stat-value">${escapeHtml(formatCapital(region.capital))}</span>
            </div>
            <div class="drawer-stat-card">
                <span class="drawer-stat-label">Approx. Area</span>
                <span class="drawer-stat-value">${escapeHtml(region.formattedArea || 'Unknown')}</span>
            </div>
        `;
        drawerBodyEl.appendChild(statsGrid);

        // 2. Overview & History
        drawerBodyEl.appendChild(createTextSection('Overview', region.description || 'No description available.'));
        drawerBodyEl.appendChild(createTextSection('History', region.history || 'No history available.'));

        // 3. Primary Games (Compact Media Tiles)
        if (region.primaryGames.length > 0) {
            const sec = document.createElement('section');
            sec.className = 'drawer-section';
            const secHeader = document.createElement('div');
            secHeader.className = 'drawer-section-header';
            secHeader.innerHTML = `<h4>Primary Setting</h4><span class="drawer-section-count">${region.primaryGames.length} ${region.primaryGames.length === 1 ? 'title' : 'titles'}</span>`;

            const list = document.createElement('div');
            list.className = 'drawer-games-list';

            for (const game of region.primaryGames) {
                const tile = document.createElement(game.falcomWikiUrl ? 'a' : 'div');
                tile.className = 'drawer-game-tile';
                if (game.falcomWikiUrl) {
                    tile.href = game.falcomWikiUrl;
                    tile.target = '_blank';
                    tile.rel = 'noopener noreferrer';
                }
                tile.title = `${game.englishTitle} (${game.japaneseTitleRomaji})`;

                const thumb = document.createElement('img');
                thumb.className = 'drawer-game-thumb';
                thumb.src = `assets/grid/${game.assetName}.jpg`;
                thumb.alt = game.englishTitle;
                thumb.loading = 'lazy';

                const info = document.createElement('div');
                info.className = 'drawer-game-info';

                const title = document.createElement('span');
                title.className = 'drawer-game-title';
                title.textContent = game.englishTitle;

                const year = getGameReleaseYear(game);
                const meta = document.createElement('span');
                meta.className = 'drawer-game-meta';
                meta.textContent = year ? `${year} · ${game.arc}` : game.arc;

                info.append(title, meta);
                tile.append(thumb, info);
                list.appendChild(tile);
            }

            sec.append(secHeader, list);
            drawerBodyEl.appendChild(sec);
        }

        // 4. Also Featured In (Compact Pills)
        if (region.featuredGames.length > 0) {
            const featSec = document.createElement('section');
            featSec.className = 'drawer-section';
            const secHeader = document.createElement('div');
            secHeader.className = 'drawer-section-header';
            const label = region.primaryGames.length > 0 ? 'Also Featured In' : 'Featured In';
            secHeader.innerHTML = `<h4>${label}</h4>`;

            const pills = document.createElement('div');
            pills.className = 'drawer-featured-pills';
            for (const g of region.featuredGames) {
                const pill = document.createElement(g.falcomWikiUrl ? 'a' : 'span');
                pill.className = 'drawer-featured-pill';
                if (g.falcomWikiUrl) {
                    pill.href = g.falcomWikiUrl;
                    pill.target = '_blank';
                    pill.rel = 'noopener noreferrer';
                }
                const year = getGameReleaseYear(g);
                pill.innerHTML = `<span>${escapeHtml(g.englishTitle)}</span>${year ? `<span class="drawer-featured-year">${year}</span>` : ''}`;
                pills.appendChild(pill);
            }

            featSec.append(secHeader, pills);
            drawerBodyEl.appendChild(featSec);
        }

        drawerBodyEl.scrollTop = 0;
    }

    function createTextSection(heading, bodyText) {
        const sec = document.createElement('section');
        sec.className = 'drawer-section';
        const secHeader = document.createElement('div');
        secHeader.className = 'drawer-section-header';
        const h4 = document.createElement('h4');
        h4.textContent = heading;
        secHeader.appendChild(h4);

        const p = document.createElement('p');
        p.textContent = bodyText;
        sec.append(secHeader, p);
        return sec;
    }

    // Swipe-down to dismiss mobile bottom sheet with live drag feedback
    let sheetDragState = null;
    const startSheetDrag = (e) => {
        if (!viewport.isMobileLayout() || !state.selectedId) return;
        if (e.target.closest('button, a')) return;
        sheetDragState = { pointerId: e.pointerId, startY: e.clientY, dy: 0 };
        drawerEl.classList.add('is-dragging-sheet');
    };
    drawerHandleEl.addEventListener('pointerdown', startSheetDrag);
    drawerHeaderEl.addEventListener('pointerdown', startSheetDrag);

    window.addEventListener('pointermove', (e) => {
        if (!sheetDragState || e.pointerId !== sheetDragState.pointerId) return;
        const dy = Math.max(0, e.clientY - sheetDragState.startY);
        sheetDragState.dy = dy;
        drawerEl.style.transform = `translate3d(0, ${dy}px, 0)`;
    });

    const endSheetDrag = (e) => {
        if (!sheetDragState || e.pointerId !== sheetDragState.pointerId) return;
        const dy = sheetDragState.dy;
        sheetDragState = null;
        drawerEl.classList.remove('is-dragging-sheet');
        drawerEl.style.transform = '';
        if (dy > 64) {
            selectRegion(null, { updateHash: true });
        }
    };
    window.addEventListener('pointerup', endSheetDrag);
    window.addEventListener('pointercancel', endSheetDrag);

    // --- Search & Zero-Scroll Filter UI ---
    function getSearchMatches(query) {
        const q = query.trim().toLowerCase();
        if (!q) return [];
        return regions.filter(region => {
            if (region.name.toLowerCase().includes(q)) return true;
            if ((region.capital || '').toLowerCase().includes(q)) return true;
            if ((region.government || '').toLowerCase().includes(q)) return true;
            return region.allGames.some(g =>
                g.englishTitle.toLowerCase().includes(q) ||
                (g.japaneseTitleRomaji || '').toLowerCase().includes(q) ||
                (g.japaneseTitleKanji || '').toLowerCase().includes(q) ||
                (g.arc || '').toLowerCase().includes(q)
            );
        });
    }

    function closeSearchDropdown() {
        searchResultsEl.hidden = true;
        searchInput.setAttribute('aria-expanded', 'false');
        searchInput.removeAttribute('aria-activedescendant');
    }

    function renderSearchDropdown() {
        const q = searchInput.value;
        const hasText = q.length > 0;
        searchClearBtn.hidden = !hasText;
        searchKbdEl.hidden = hasText;

        const matches = getSearchMatches(q);
        state.currentSearchMatches = matches;
        state.highlightedSearchIndex = matches.length > 0 ? 0 : -1;

        if (!q.trim()) {
            closeSearchDropdown();
            searchResultsEl.replaceChildren();
            return;
        }

        searchResultsEl.replaceChildren();
        if (matches.length === 0) {
            const empty = document.createElement('li');
            empty.className = 'search-empty';
            empty.setAttribute('role', 'status');
            empty.textContent = 'No matching territories or games.';
            searchResultsEl.appendChild(empty);
            searchInput.removeAttribute('aria-activedescendant');
        } else {
            matches.forEach((region, idx) => {
                const li = document.createElement('li');
                li.id = `search-option-${idx}`;
                li.className = 'search-result-item' + (idx === 0 ? ' is-highlighted' : '');
                li.setAttribute('role', 'option');
                li.setAttribute('aria-selected', idx === 0 ? 'true' : 'false');
                li.dataset.regionId = region.id;

                const main = document.createElement('div');
                main.className = 'search-result-main';
                const name = document.createElement('span');
                name.className = 'search-result-name';
                name.textContent = region.name;
                const sub = document.createElement('span');
                sub.className = 'search-result-sub';
                sub.textContent = `${region.government} · ${formatCapital(region.capital)}`;
                main.append(name, sub);

                const tag = document.createElement('span');
                tag.className = 'search-result-tag';
                tag.textContent = region.regionType;

                li.append(main, tag);
                li.addEventListener('pointerenter', () => {
                    state.highlightedSearchIndex = idx;
                    updateSearchHighlight({ scroll: false });
                });
                li.addEventListener('click', () => chooseSearchRegion(region.id));
                searchResultsEl.appendChild(li);
            });
            searchInput.setAttribute('aria-activedescendant', 'search-option-0');
        }

        searchResultsEl.hidden = false;
        searchInput.setAttribute('aria-expanded', 'true');
    }

    function chooseSearchRegion(regionId) {
        dismissHint();
        closeSearchDropdown();
        searchInput.blur();
        selectRegion(regionId, { flyTo: true, updateHash: true, focusDrawer: true, triggerEl: searchInput });
    }

    searchInput.addEventListener('input', renderSearchDropdown);
    searchInput.addEventListener('focus', () => {
        if (searchInput.value.trim()) renderSearchDropdown();
    });

    searchClearBtn.addEventListener('click', () => {
        searchInput.value = '';
        renderSearchDropdown();
        searchInput.focus();
    });

    searchInput.addEventListener('keydown', (e) => {
        if (searchResultsEl.hidden || state.currentSearchMatches.length === 0) {
            if (e.key === 'Escape') {
                searchInput.value = '';
                renderSearchDropdown();
                searchInput.blur();
            }
            return;
        }

        const len = state.currentSearchMatches.length;
        if (e.key === 'ArrowDown') {
            e.preventDefault();
            state.highlightedSearchIndex = (state.highlightedSearchIndex + 1) % len;
            updateSearchHighlight();
        } else if (e.key === 'ArrowUp') {
            e.preventDefault();
            state.highlightedSearchIndex = (state.highlightedSearchIndex - 1 + len) % len;
            updateSearchHighlight();
        } else if (e.key === 'Enter') {
            e.preventDefault();
            const picked = state.currentSearchMatches[Math.max(0, state.highlightedSearchIndex)];
            if (picked) chooseSearchRegion(picked.id);
        } else if (e.key === 'Escape') {
            closeSearchDropdown();
        }
    });

    function updateSearchHighlight({ scroll = true } = {}) {
        const items = searchResultsEl.querySelectorAll('.search-result-item');
        items.forEach((item, idx) => {
            const active = idx === state.highlightedSearchIndex;
            item.classList.toggle('is-highlighted', active);
            item.setAttribute('aria-selected', String(active));
            if (active) {
                searchInput.setAttribute('aria-activedescendant', item.id);
                if (scroll) item.scrollIntoView({ block: 'nearest' });
            }
        });
    }

    document.addEventListener('click', (e) => {
        if (!e.target.closest('.hud-search-wrap')) {
            closeSearchDropdown();
        }
    });

    function syncFilterButtons() {
        typeFiltersEl.querySelectorAll('.filter-pill').forEach(btn => {
            const active = btn.dataset.type === state.typeFilter;
            btn.classList.toggle('active', active);
            btn.setAttribute('aria-pressed', String(active));
        });
    }

    function applyFilterChange({ announceChange = false } = {}) {
        syncFilterButtons();
        if (state.selectedId) {
            const activeRegion = regions.find(r => r.id === state.selectedId);
            if (activeRegion && !regionMatchesFilter(activeRegion)) {
                selectRegion(null, { updateHash: true });
            }
        }
        updateMapVisualState();
        if (announceChange) {
            const count = regions.filter(regionMatchesFilter).length;
            announce(`Showing ${count} of ${regions.length} territories.`);
        }
    }

    typeFiltersEl.addEventListener('click', (e) => {
        const pill = e.target.closest('.filter-pill');
        if (!pill) return;
        dismissHint();

        state.typeFilter = pill.dataset.type;
        applyFilterChange({ announceChange: true });
    });

    // --- Map Zoom Buttons & Global Keyboard Shortcuts ---
    zoomInBtn.addEventListener('click', () => {
        dismissHint();
        viewport.zoomBy(1.45, null, null, { animate: true });
    });

    zoomOutBtn.addEventListener('click', () => {
        dismissHint();
        viewport.zoomBy(1 / 1.45, null, null, { animate: true });
    });

    zoomResetBtn.addEventListener('click', () => {
        dismissHint();
        viewport.fitToScreen();
    });

    window.addEventListener('keydown', (e) => {
        if (e.ctrlKey || e.metaKey || e.altKey) return;
        const activeTag = document.activeElement?.tagName;
        if (activeTag === 'INPUT' || activeTag === 'TEXTAREA') return;

        if (e.key === '/') {
            e.preventDefault();
            searchInput.focus();
            searchInput.select();
        } else if (e.key === 'Escape' && state.selectedId) {
            selectRegion(null, { updateHash: true, restoreFocus: true });
        } else if (e.key === '+' || e.key === '=') {
            viewport.zoomBy(1.35, null, null, { animate: true });
        } else if (e.key === '-' || e.key === '_') {
            viewport.zoomBy(1 / 1.35, null, null, { animate: true });
        } else if (e.key === '0') {
            viewport.fitToScreen();
        }
    });

    // --- URL Hash Deep-Linking ---
    function syncFromHash({ immediate = false } = {}) {
        const raw = window.location.hash.replace(/^#/, '').trim().toLowerCase();
        if (!raw) {
            if (state.selectedId) {
                selectRegion(null, { updateHash: false });
            }
            return;
        }
        let decoded = '';
        try {
            decoded = decodeURIComponent(raw);
        } catch {
            return;
        }
        const match = regions.find(r => r.id.toLowerCase() === decoded);
        if (match) {
            dismissHint();
            selectRegion(match.id, { flyTo: true, immediate, updateHash: false });
        }
    }

    window.addEventListener('hashchange', () => syncFromHash({ immediate: false }));
    window.addEventListener('popstate', () => syncFromHash({ immediate: false }));

    // Initial render
    syncFilterButtons();
    updateMapVisualState();
    viewport.fitToScreen({ immediate: true });
    syncFromHash({ immediate: true });
}

function escapeHtml(str) {
    return String(str)
        .replace(/&/g, '&amp;')
        .replace(/</g, '&lt;')
        .replace(/>/g, '&gt;')
        .replace(/"/g, '&quot;')
        .replace(/'/g, '&#39;');
}
