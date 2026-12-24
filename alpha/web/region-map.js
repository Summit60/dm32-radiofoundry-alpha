// SPDX-License-Identifier: MIT
// Copyright (c) 2026 Summit Radio Designs
"use strict";

const regionBoundary = (() => {
    const points = [];
    let finished = false;
    let drawing = false;
    let map, boundary, repeaterDots, renderer, highlighted;
    const status = document.querySelector("#region-status");
    const undo = document.querySelector("#region-undo");
    const clear = document.querySelector("#region-clear");
    const finish = document.querySelector("#region-finish");

    function render() {
        boundary.setLatLngs(points);
        document.querySelector("#custom").dispatchEvent(new Event("boundarychange"));
        undo.disabled = !drawing || points.length === 0;
        finish.disabled = points.length < 3 || finished;
        status.textContent = drawing ? points.length + " points placed. Click Finish boundary when ready." : finished ? "Boundary ready." : "Choose a region or draw your own boundary.";
    }

    function initialize() {
        map = L.map("region-map", { doubleClickZoom: false, preferCanvas:true }).setView([46, -98], 3);
        map.attributionControl.addAttribution("Natural Earth");
        const overviewPane = map.createPane("offlineOverview");
        overviewPane.style.zIndex = "190";
        L.geoJSON(REGION_GEOGRAPHY, {
            pane: "offlineOverview",
            interactive: false,
            style: { color: "#829891", weight: 1, fillColor: "#496052", fillOpacity: 1 }
        }).addTo(map);
        const detail = L.tileLayer("https://basemap.nationalmap.gov/arcgis/rest/services/USGSTopo/MapServer/tile/{z}/{y}/{x}", {
            attribution: "U.S. Geological Survey", maxNativeZoom: 16, maxZoom: 19
        });
        L.control.layers({ "Offline overview": L.layerGroup(), "USGS topo (U.S.)": detail }).addTo(map);
        detail.addTo(map);
        repeaterDots = L.layerGroup().addTo(map);
        renderer = L.canvas();
        boundary = L.polygon([], { color: "#67bf26", weight: 3 }).addTo(map);
        map.on("click", ({ latlng }) => {
            if (!drawing) return;
            points.push([latlng.lat, latlng.lng]);
            render();
        });
        render();
    }

    undo.addEventListener("click", () => { points.pop(); finished = false; render(); });
    clear.addEventListener("click", () => {
        const area = document.querySelector("#area");
        area.value = "United States and Canada";
        area.dispatchEvent(new Event("change", { bubbles: true }));
    });
    finish.addEventListener("click", () => {
        const area = points.reduce((sum, [lat, lng], i) => {
            const [nextLat, nextLng] = points[(i + 1) % points.length];
            return sum + lng * nextLat - nextLng * lat;
        }, 0);
        if (Math.abs(area) < 1e-10) {
            status.textContent = "Place points that enclose an area.";
            return;
        }
        drawing = false;
        finished = true;
        render();
    });

    function open() {
        if (map) {
            requestAnimationFrame(() => map.invalidateSize());
            return;
        }
        initialize();
    }

    function reset() {
        points.length = 0;
        finished = false;
        drawing = false;
        if (map) render();
    }

    function start() {
        reset();
        drawing = true;
        open();
        status.textContent = "Click the boundary corners, then select Finish boundary.";
    }

    function showRepeaters(rows) {
        if (!repeaterDots) return;
        repeaterDots.clearLayers();
        if(highlighted){highlighted.remove();highlighted=null;}
        const stride = Math.max(1, Math.ceil(rows.length / 2200));
        const plotted=Math.ceil(rows.length/stride),radius=plotted>1200?3:plotted>300?3.8:4.8;
        document.querySelector("#region-dot-count").textContent=rows.length?`${plotted.toLocaleString()} map markers drawn out of ${rows.length.toLocaleString()} entries (some overlap).`:"No map markers in the current selection.";
        for (let i = 0; i < rows.length; i += stride) {
            const row = rows[i];
            L.circleMarker([row.lat, row.lon], {
                renderer, radius, stroke: true, color: "#14202d", weight: 1, opacity: 0.95, fillColor: row.dmr?"#ffc679":row.p25?"#86b7ff":row.nxdn?"#d7a7ff":row.ysf?"#f09ca5":"#62dcae", fillOpacity: 0.96, interactive: false
            }).addTo(repeaterDots);
        }
    }

    function focus(row){
        if(!map)return;
        if(highlighted)highlighted.remove();
        highlighted=L.circleMarker([row.lat,row.lon],{radius:9,color:"#ffffff",weight:3,fillColor:"#8cc2ef",fillOpacity:1,interactive:false}).addTo(map);
        map.setView([row.lat,row.lon],Math.max(map.getZoom(),9));
        document.querySelector("#region-map").scrollIntoView({block:"nearest"});
    }
    return { open, reset, start, showRepeaters, focus, get points() { return points; }, get finished() { return finished; } };
})();
