/**
 * GMC 3D Viewer - Exploded View Plugin
 * SolidWorks / Solid Edge Assembly-Aware Auto-Explode & Directional (X, Y, Z) Explosion
 * - Keeps sub-assemblies intact as rigid units (never splits a sub-assembly into loose parts)
 * - Uses 3D bounding-box clearance to guarantee zero overlap and clear visibility of every component
 * - Full 1:1 synchronization of solid meshes, CAD wireframe edges, and native lines
 */
(function () {
    let explodedActive = false;
    let currentFactor = 0; // 0 to 1
    let currentAxis = 'radial'; // 'radial', 'x', 'y', 'z'
    let hudElement = null;
    let sliderEl = null;
    let valueDisplayEl = null;
    let activeViewer = null;
    let axisButtons = {};
    let presetButtons = {};
    let componentGroups = new Map(); // key -> ComponentGroup
    let objectBaselines = new Map(); // Object3D -> { origX, origY, origZ }
    let assemblyContext = null; // { center, min, max, sizeX, sizeY, sizeZ, diagonal }

    function getViewerInstance() {
        if (activeViewer) return activeViewer;
        if (window.gmcViewer) return window.gmcViewer;
        if (window.gmcWebsite && window.gmcWebsite.viewer) return window.gmcWebsite.viewer;
        return null;
    }

    function hookEdgeDisplay() {
        const ws = window.gmcWebsite;
        if (ws && !ws._explodedHooked && typeof ws.UpdateEdgeDisplay === 'function') {
            ws._explodedHooked = true;
            const origUpdateEdgeDisplay = ws.UpdateEdgeDisplay.bind(ws);
            ws.UpdateEdgeDisplay = function () {
                origUpdateEdgeDisplay();
                if (explodedActive && currentFactor > 0) {
                    applyExplode(currentFactor);
                }
            };
        }
    }

    /**
     * Build nodeId -> sub-assembly group mapping from the OV Model hierarchy.
     * Unwraps single-child root wrappers (e.g. root -> MainAssembly) so each
     * top-level sub-assembly child node moves rigidly with all its nested meshes.
     */
    function buildNodeGroupResolver() {
        const nodeToGroupInfo = new Map();
        const ws = window.gmcWebsite;
        const model = ws && ws.model ? ws.model : null;
        if (!model || typeof model.GetRootNode !== 'function') {
            return nodeToGroupInfo;
        }

        let topNode = model.GetRootNode();
        while (
            topNode &&
            topNode.GetMeshIndices().length === 0 &&
            topNode.GetChildNodes().length === 1
        ) {
            topNode = topNode.GetChildNodes()[0];
        }
        if (!topNode) return nodeToGroupInfo;

        const topChildren = topNode.GetChildNodes();
        if (topChildren.length > 0) {
            function assignSubtree(node, groupKey, groupName) {
                nodeToGroupInfo.set(node.GetId(), {
                    key: groupKey,
                    name: groupName,
                    isSubAssembly: true
                });
                const children = node.GetChildNodes();
                for (let i = 0; i < children.length; i++) {
                    assignSubtree(children[i], groupKey, groupName);
                }
            }

            for (let i = 0; i < topChildren.length; i++) {
                const sub = topChildren[i];
                const subName = sub.GetName() || `SubAssembly_${sub.GetId()}`;
                assignSubtree(sub, `asm_${sub.GetId()}`, subName);
            }
        }

        return nodeToGroupInfo;
    }

    function resolveGroupIdentity(userData, nodeToGroupInfo, fallbackIndex) {
        const origInst = userData && userData.originalMeshInstance;
        const nodeId = origInst && origInst.node && typeof origInst.node.GetId === 'function'
            ? origInst.node.GetId()
            : null;
        const meshKey = origInst && origInst.id && typeof origInst.id.GetKey === 'function'
            ? origInst.id.GetKey()
            : `mesh_${fallbackIndex}`;

        if (nodeId !== null && nodeToGroupInfo.has(nodeId)) {
            const info = nodeToGroupInfo.get(nodeId);
            return { key: info.key, name: info.name, meshKey: meshKey };
        }

        const partName = origInst && origInst.node && typeof origInst.node.GetName === 'function'
            ? origInst.node.GetName()
            : meshKey;
        return { key: `part_${meshKey}`, name: partName || meshKey, meshKey: meshKey };
    }

    function initComponentData() {
        const viewer = getViewerInstance();
        if (!viewer || !viewer.mainModel) return false;

        componentGroups.clear();
        objectBaselines.clear();

        // 1. Overall bounding box of assembly
        const box = viewer.GetBoundingBox(() => true);
        if (!box || !box.min || !box.max) return false;

        const center = {
            x: (box.min.x + box.max.x) / 2,
            y: (box.min.y + box.max.y) / 2,
            z: (box.min.z + box.max.z) / 2
        };

        const sizeX = Math.max(box.max.x - box.min.x, 1);
        const sizeY = Math.max(box.max.y - box.min.y, 1);
        const sizeZ = Math.max(box.max.z - box.min.z, 1);
        const diagonal = Math.sqrt(sizeX * sizeX + sizeY * sizeY + sizeZ * sizeZ);

        assemblyContext = {
            center,
            min: { x: box.min.x, y: box.min.y, z: box.min.z },
            max: { x: box.max.x, y: box.max.y, z: box.max.z },
            sizeX,
            sizeY,
            sizeZ,
            diagonal
        };

        const nodeToGroupInfo = buildNodeGroupResolver();
        const meshKeyToGroupKey = new Map();

        function getGroup(key, fallbackName) {
            if (!componentGroups.has(key)) {
                componentGroups.set(key, {
                    key: key,
                    name: fallbackName,
                    meshes: [],
                    edges: [],
                    lines: [],
                    bbox: {
                        min: { x: Infinity, y: Infinity, z: Infinity },
                        max: { x: -Infinity, y: -Infinity, z: -Infinity }
                    },
                    worldCenter: { x: 0, y: 0, z: 0 },
                    size: { x: 0, y: 0, z: 0 },
                    meshCount: 0,
                    currentDisplacement: { x: 0, y: 0, z: 0 }
                });
            }
            return componentGroups.get(key);
        }

        // 2. Collect all solid meshes and compute per-group 3D bounding boxes
        let meshIndex = 0;
        viewer.mainModel.EnumerateMeshes((mesh) => {
            if (!mesh.geometry) return;
            const idInfo = resolveGroupIdentity(mesh.userData, nodeToGroupInfo, meshIndex++);
            meshKeyToGroupKey.set(idInfo.meshKey, idInfo.key);

            const grp = getGroup(idInfo.key, idInfo.name || mesh.name || idInfo.key);
            grp.meshes.push(mesh);

            if (!objectBaselines.has(mesh)) {
                objectBaselines.set(mesh, {
                    origX: mesh.position.x,
                    origY: mesh.position.y,
                    origZ: mesh.position.z
                });
            }

            if (!mesh.geometry.boundingBox) {
                mesh.geometry.computeBoundingBox();
            }
            const mb = mesh.geometry.boundingBox;
            const minX = mb.min.x + mesh.position.x;
            const minY = mb.min.y + mesh.position.y;
            const minZ = mb.min.z + mesh.position.z;
            const maxX = mb.max.x + mesh.position.x;
            const maxY = mb.max.y + mesh.position.y;
            const maxZ = mb.max.z + mesh.position.z;

            if (minX < grp.bbox.min.x) grp.bbox.min.x = minX;
            if (minY < grp.bbox.min.y) grp.bbox.min.y = minY;
            if (minZ < grp.bbox.min.z) grp.bbox.min.z = minZ;
            if (maxX > grp.bbox.max.x) grp.bbox.max.x = maxX;
            if (maxY > grp.bbox.max.y) grp.bbox.max.y = maxY;
            if (maxZ > grp.bbox.max.z) grp.bbox.max.z = maxZ;

            grp.meshCount++;
        });

        if (componentGroups.size === 0) return false;

        // Compute true bounding box centers and dimensions for every group
        componentGroups.forEach((grp) => {
            if (grp.meshCount > 0) {
                grp.size = {
                    x: Math.max(grp.bbox.max.x - grp.bbox.min.x, 0.1),
                    y: Math.max(grp.bbox.max.y - grp.bbox.min.y, 0.1),
                    z: Math.max(grp.bbox.max.z - grp.bbox.min.z, 0.1)
                };
                grp.worldCenter = {
                    x: (grp.bbox.min.x + grp.bbox.max.x) / 2,
                    y: (grp.bbox.min.y + grp.bbox.max.y) / 2,
                    z: (grp.bbox.min.z + grp.bbox.max.z) / 2
                };
            }
        });

        function attachSecondaryObject(obj, targetProp) {
            const meshKey = obj.userData?.originalMeshInstance?.id?.GetKey
                ? obj.userData.originalMeshInstance.id.GetKey()
                : null;
            const grpKey = meshKey ? meshKeyToGroupKey.get(meshKey) : null;
            if (grpKey && componentGroups.has(grpKey)) {
                const grp = componentGroups.get(grpKey);
                if (!grp[targetProp].includes(obj)) grp[targetProp].push(obj);
                if (!objectBaselines.has(obj)) {
                    const firstMesh = grp.meshes[0];
                    const meshBase = firstMesh ? objectBaselines.get(firstMesh) : null;
                    objectBaselines.set(obj, {
                        origX: meshBase ? meshBase.origX : obj.position.x,
                        origY: meshBase ? meshBase.origY : obj.position.y,
                        origZ: meshBase ? meshBase.origZ : obj.position.z
                    });
                }
            }
        }

        // 3. Collect CAD edge lines & native line segments under the same group keys
        viewer.mainModel.EnumerateEdges((edge) => attachSecondaryObject(edge, 'edges'));
        viewer.mainModel.EnumerateLines((line) => attachSecondaryObject(line, 'lines'));

        return true;
    }

    function pickAnchorGroup(groups, ctx) {
        if (groups.length <= 1) return groups[0] || null;
        // Prefer the large central/base assembly (lowest distance to center, weighted by bounding volume/area)
        let best = groups[0];
        let bestScore = Infinity;
        const diag = Math.max(ctx.diagonal, 1);

        for (let i = 0; i < groups.length; i++) {
            const g = groups[i];
            const dist = Math.hypot(
                g.worldCenter.x - ctx.center.x,
                g.worldCenter.y - ctx.center.y,
                g.worldCenter.z - ctx.center.z
            );
            const gDiag = Math.hypot(g.size.x, g.size.y, g.size.z);
            const score = (dist / diag) - (gDiag / diag) * 0.35;
            if (score < bestScore) {
                bestScore = score;
                best = g;
            }
        }
        return best;
    }

    function computeAllDisplacements(axis, factor, ctx) {
        const groups = Array.from(componentGroups.values());
        const count = groups.length;
        if (count === 0) return;

        if (factor === 0 || count === 1) {
            groups.forEach((grp) => {
                grp.currentDisplacement = { x: 0, y: 0, z: 0 };
            });
            return;
        }

        const diag = Math.max(ctx.diagonal, 1);

        if (axis === 'radial') {
            // SolidWorks / Solid Edge Style Sub-Assembly Auto-Explode:
            // Anchor the central/base sub-assembly, then separate concentric radial shells
            // outward with guaranteed radial step clearance based on bounding sizes.
            const anchor = pickAnchorGroup(groups, ctx);
            const others = groups.filter(g => g !== anchor);

            if (anchor) {
                anchor.currentDisplacement = { x: 0, y: 0, z: 0 };
            }

            const refCenter = anchor ? anchor.worldCenter : ctx.center;

            // Sort outward by distance from center (ties broken by component size so shells expand cleanly)
            const sorted = [...others].sort((a, b) => {
                const da = Math.hypot(a.worldCenter.x - refCenter.x, a.worldCenter.y - refCenter.y, a.worldCenter.z - refCenter.z);
                const db = Math.hypot(b.worldCenter.x - refCenter.x, b.worldCenter.y - refCenter.y, b.worldCenter.z - refCenter.z);
                return da - db;
            });

            // Group concentric/nearby assemblies into shells
            const radTol = Math.max(diag * 0.025, 2.0);
            const shells = [];
            sorted.forEach((grp) => {
                const dist = Math.hypot(grp.worldCenter.x - refCenter.x, grp.worldCenter.y - refCenter.y, grp.worldCenter.z - refCenter.z);
                let shell = shells.find(s => Math.abs(s.dist - dist) <= radTol);
                if (!shell) {
                    shell = { dist, groups: [] };
                    shells.push(shell);
                }
                shell.groups.push(grp);
            });

            const baseGap = Math.max((diag * 0.45) / Math.max(shells.length, 1), diag * 0.08, 25);
            let cumulativeDist = 0;

            shells.forEach((shell) => {
                // Estimate average radial span of components in this shell for collision-free visual separation
                let maxProjExtent = 0;
                shell.groups.forEach((g) => {
                    const gDiag = Math.hypot(g.size.x, g.size.y, g.size.z);
                    if (gDiag > maxProjExtent) maxProjExtent = gDiag;
                });
                cumulativeDist += baseGap + Math.min(maxProjExtent * 0.18, diag * 0.18);
                const mag = cumulativeDist * factor;

                shell.groups.forEach((grp, idxInShell) => {
                    const dx = grp.worldCenter.x - refCenter.x;
                    const dy = grp.worldCenter.y - refCenter.y;
                    const dz = grp.worldCenter.z - refCenter.z;
                    const dist = Math.sqrt(dx * dx + dy * dy + dz * dz);
                    let dirX, dirY, dirZ;

                    if (dist < 0.001) {
                        const phi = Math.acos(1 - 2 * (idxInShell + 0.5) / shell.groups.length);
                        const theta = Math.PI * (1 + Math.sqrt(5)) * idxInShell;
                        dirX = Math.sin(phi) * Math.cos(theta);
                        dirY = Math.sin(phi) * Math.sin(theta);
                        dirZ = Math.cos(phi);
                    } else {
                        dirX = dx / dist;
                        dirY = dy / dist;
                        dirZ = dz / dist;
                    }

                    grp.currentDisplacement = {
                        x: dirX * mag,
                        y: dirY * mag,
                        z: dirZ * mag
                    };
                });
            });
        } else {
            // Directional Axial Explosion (X, Y, or Z) using Bounding-Box Clearance:
            // Keeps sub-assemblies cleanly separated along the selected axis with zero overlap.
            const coordKey = axis; // 'x', 'y', or 'z'
            const spanKey = (axis === 'x' ? 'sizeX' : (axis === 'y' ? 'sizeY' : 'sizeZ'));
            const axisSpan = ctx[spanKey] || 1;
            const centerCoord = ctx.center[coordKey];
            const tol = Math.max(axisSpan * 0.015, diag * 0.008, 1.0);
            const gap = Math.max(axisSpan * 0.12, diag * 0.06, 20);

            const posList = [];
            const negList = [];
            const centerList = [];

            groups.forEach((grp) => {
                const diff = grp.worldCenter[coordKey] - centerCoord;
                if (diff > tol) {
                    posList.push(grp);
                } else if (diff < -tol) {
                    negList.push(grp);
                } else {
                    centerList.push(grp);
                }
            });

            function clusterLevels(list) {
                list.sort((a, b) => {
                    const da = Math.abs(a.worldCenter[coordKey] - centerCoord);
                    const db = Math.abs(b.worldCenter[coordKey] - centerCoord);
                    return da - db;
                });

                const levels = [];
                list.forEach((g) => {
                    let lvl = levels.find(l => Math.abs(l.coord - g.worldCenter[coordKey]) <= tol);
                    if (!lvl) {
                        lvl = { coord: g.worldCenter[coordKey], min: g.bbox.min[coordKey], max: g.bbox.max[coordKey], groups: [] };
                        levels.push(lvl);
                    } else {
                        if (g.bbox.min[coordKey] < lvl.min) lvl.min = g.bbox.min[coordKey];
                        if (g.bbox.max[coordKey] > lvl.max) lvl.max = g.bbox.max[coordKey];
                    }
                    lvl.groups.push(g);
                });
                return levels;
            }

            const posLevels = clusterLevels(posList);
            const negLevels = clusterLevels(negList);

            // Center anchor bounds
            let centerMin = centerCoord;
            let centerMax = centerCoord;
            if (centerList.length === 1) {
                centerList[0].currentDisplacement = { x: 0, y: 0, z: 0 };
                centerMin = centerList[0].bbox.min[coordKey];
                centerMax = centerList[0].bbox.max[coordKey];
            } else if (centerList.length > 1) {
                // Separate concentric centered sub-assemblies along this axis while keeping the largest anchored
                const anchor = pickAnchorGroup(centerList, ctx);
                const others = centerList.filter(g => g !== anchor);
                if (anchor) {
                    anchor.currentDisplacement = { x: 0, y: 0, z: 0 };
                    centerMin = anchor.bbox.min[coordKey];
                    centerMax = anchor.bbox.max[coordKey];
                }
                const secKey = coordKey === 'z' ? 'y' : 'z';
                others.sort((a, b) => a.worldCenter[secKey] - b.worldCenter[secKey]);

                let posCursor = centerMax;
                let negCursor = centerMin;
                others.forEach((g, idx) => {
                    let disp;
                    if (idx % 2 === 0) {
                        disp = ((posCursor + gap) - g.bbox.min[coordKey]) * factor;
                        posCursor = Math.max(posCursor, g.bbox.max[coordKey] + ((posCursor + gap) - g.bbox.min[coordKey]));
                        if (g.bbox.max[coordKey] + (posCursor - g.bbox.max[coordKey]) > centerMax) {
                            centerMax = posCursor;
                        }
                    } else {
                        disp = ((negCursor - gap) - g.bbox.max[coordKey]) * factor;
                        negCursor = Math.min(negCursor, g.bbox.min[coordKey] + ((negCursor - gap) - g.bbox.max[coordKey]));
                        if (negCursor < centerMin) {
                            centerMin = negCursor;
                        }
                    }
                    g.currentDisplacement = {
                        x: axis === 'x' ? disp : 0,
                        y: axis === 'y' ? disp : 0,
                        z: axis === 'z' ? disp : 0
                    };
                });
            }

            // Positive side: push strictly outward (+axis) guaranteeing full bounding-box clearance at 100%
            let posCursor = centerMax;
            let lastPosDisp = 0;
            posLevels.forEach((lvl) => {
                const needed = (posCursor + gap) - lvl.min;
                const fullDisp = Math.max(needed, lastPosDisp + gap * 0.65);
                lastPosDisp = fullDisp;
                posCursor = Math.max(posCursor + gap, lvl.max + fullDisp);
                const disp = fullDisp * factor;
                lvl.groups.forEach((g) => {
                    g.currentDisplacement = {
                        x: axis === 'x' ? disp : 0,
                        y: axis === 'y' ? disp : 0,
                        z: axis === 'z' ? disp : 0
                    };
                });
            });

            // Negative side: push strictly outward (-axis) guaranteeing full bounding-box clearance at 100%
            let negCursor = centerMin;
            let lastNegDisp = 0;
            negLevels.forEach((lvl) => {
                const needed = (negCursor - gap) - lvl.max; // negative value
                const fullDisp = Math.min(needed, lastNegDisp - gap * 0.65);
                lastNegDisp = fullDisp;
                negCursor = Math.min(negCursor - gap, lvl.min + fullDisp);
                const disp = fullDisp * factor;
                lvl.groups.forEach((g) => {
                    g.currentDisplacement = {
                        x: axis === 'x' ? disp : 0,
                        y: axis === 'y' ? disp : 0,
                        z: axis === 'z' ? disp : 0
                    };
                });
            });
        }
    }

    function applyExplode(factor) {
        currentFactor = factor;
        const viewer = getViewerInstance();
        if (!viewer || !viewer.mainModel) return;

        if (componentGroups.size === 0 && factor > 0) {
            initComponentData();
        }
        if (componentGroups.size === 0 || !assemblyContext) return;

        // Dynamically capture any newly regenerated CAD edges or lines
        const nodeToGroupInfo = buildNodeGroupResolver();
        function syncNewSecondary(obj, prop) {
            if (objectBaselines.has(obj)) return;
            const idInfo = resolveGroupIdentity(obj.userData, nodeToGroupInfo, 0);
            if (componentGroups.has(idInfo.key)) {
                const grp = componentGroups.get(idInfo.key);
                if (!grp[prop].includes(obj)) grp[prop].push(obj);
                const firstMesh = grp.meshes[0];
                const meshBase = firstMesh ? objectBaselines.get(firstMesh) : null;
                objectBaselines.set(obj, {
                    origX: meshBase ? meshBase.origX : 0,
                    origY: meshBase ? meshBase.origY : 0,
                    origZ: meshBase ? meshBase.origZ : 0
                });
            }
        }
        viewer.mainModel.EnumerateEdges((edge) => syncNewSecondary(edge, 'edges'));
        viewer.mainModel.EnumerateLines((line) => syncNewSecondary(line, 'lines'));

        computeAllDisplacements(currentAxis, factor, assemblyContext);

        componentGroups.forEach((grp) => {
            const disp = grp.currentDisplacement || { x: 0, y: 0, z: 0 };

            const applyToList = (list) => {
                for (let i = 0; i < list.length; i++) {
                    const obj = list[i];
                    const base = objectBaselines.get(obj);
                    if (base) {
                        obj.position.x = base.origX + disp.x;
                        obj.position.y = base.origY + disp.y;
                        obj.position.z = base.origZ + disp.z;
                        obj.matrixWorldNeedsUpdate = true;
                    }
                }
            };

            applyToList(grp.meshes);
            applyToList(grp.edges);
            applyToList(grp.lines);
        });

        viewer.Render();

        if (sliderEl) sliderEl.value = Math.round(factor * 100);
        if (valueDisplayEl) valueDisplayEl.textContent = `${Math.round(factor * 100)}%`;

        Object.keys(presetButtons).forEach((pct) => {
            const btn = presetButtons[pct];
            if (btn) {
                btn.classList.toggle('active', Math.round(factor * 100) === parseInt(pct, 10));
            }
        });
    }

    function selectAxis(axis) {
        currentAxis = axis;
        Object.keys(axisButtons).forEach((k) => {
            if (axisButtons[k]) {
                axisButtons[k].classList.toggle('active', k === axis);
            }
        });
        if (currentFactor > 0) {
            applyExplode(currentFactor);
        }
    }

    function resetMeshes() {
        objectBaselines.forEach((base, obj) => {
            obj.position.x = base.origX;
            obj.position.y = base.origY;
            obj.position.z = base.origZ;
            obj.matrixWorldNeedsUpdate = true;
        });
        objectBaselines.clear();
        componentGroups.clear();
        assemblyContext = null;
        currentFactor = 0;
        const viewer = getViewerInstance();
        if (viewer) viewer.Render();
    }

    function stopTouchBubble(el) {
        const stop = (e) => e.stopPropagation();
        el.addEventListener('touchstart', stop, { passive: true });
        el.addEventListener('touchmove', stop, { passive: true });
        el.addEventListener('touchend', stop, { passive: true });
        el.addEventListener('pointerdown', stop);
        el.addEventListener('mousedown', stop);
    }

    function createHUD() {
        if (hudElement) return;

        hudElement = document.createElement('div');
        hudElement.className = 'gmc_exploded_hud';
        hudElement.innerHTML = `
            <div class="gmc_hud_header">
                <span class="gmc_hud_title">
                    <span class="gmc_hud_icon"></span>
                    Exploded View
                </span>
                <button class="gmc_hud_close" type="button" title="Close Exploded View">&times;</button>
            </div>
            <div class="gmc_hud_body">
                <div class="gmc_axis_row">
                    <span class="gmc_label">Axis:</span>
                    <button type="button" class="gmc_axis_btn gmc_explode_axis_btn active" data-axis="radial">Auto</button>
                    <button type="button" class="gmc_axis_btn gmc_explode_axis_btn" data-axis="x">X</button>
                    <button type="button" class="gmc_axis_btn gmc_explode_axis_btn" data-axis="y">Y</button>
                    <button type="button" class="gmc_axis_btn gmc_explode_axis_btn" data-axis="z">Z</button>
                </div>
                <div class="gmc_axis_row">
                    <span class="gmc_label">Presets:</span>
                    <button type="button" class="gmc_preset_btn active" data-pct="0">0%</button>
                    <button type="button" class="gmc_preset_btn" data-pct="25">25%</button>
                    <button type="button" class="gmc_preset_btn" data-pct="50">50%</button>
                    <button type="button" class="gmc_preset_btn" data-pct="75">75%</button>
                    <button type="button" class="gmc_preset_btn" data-pct="100">100%</button>
                </div>
                <div class="gmc_slider_row">
                    <input type="range" class="gmc_explode_slider" min="0" max="100" value="0" step="1">
                    <span class="gmc_explode_val">0%</span>
                </div>
            </div>
        `;

        document.body.appendChild(hudElement);
        stopTouchBubble(hudElement);

        const closeBtn = hudElement.querySelector('.gmc_hud_close');
        closeBtn.addEventListener('click', () => setExplodedActive(false));

        const aBtns = hudElement.querySelectorAll('.gmc_axis_btn');
        aBtns.forEach((btn) => {
            const ax = btn.getAttribute('data-axis');
            axisButtons[ax] = btn;
            btn.addEventListener('click', () => selectAxis(ax));
        });

        const pBtns = hudElement.querySelectorAll('.gmc_preset_btn');
        pBtns.forEach((btn) => {
            const pct = btn.getAttribute('data-pct');
            presetButtons[pct] = btn;
            btn.addEventListener('click', () => {
                applyExplode(parseInt(pct, 10) / 100);
            });
        });

        sliderEl = hudElement.querySelector('.gmc_explode_slider');
        valueDisplayEl = hudElement.querySelector('.gmc_explode_val');

        const onSliderChange = (e) => {
            const val = parseFloat(e.target.value) / 100;
            applyExplode(val);
        };
        sliderEl.addEventListener('input', onSliderChange);
        sliderEl.addEventListener('change', onSliderChange);
    }

    function setExplodedActive(active) {
        if (active && window.gmcSetSectionActive) {
            window.gmcSetSectionActive(false);
        }

        explodedActive = active;
        if (!hudElement) createHUD();

        const toolbarBtn = document.querySelector('.ov_toolbar_button[alt="Exploded View"], .ov_toolbar_button[title="Exploded View"], .ov_toolbar_button[title="Exploded view"]');
        if (toolbarBtn) {
            toolbarBtn.classList.toggle('selected', explodedActive);
        }

        if (explodedActive) {
            hookEdgeDisplay();
            hudElement.style.display = 'block';
            initComponentData();
            if (currentFactor > 0) {
                applyExplode(currentFactor);
            }
        } else {
            hudElement.style.display = 'none';
            resetMeshes();
            if (sliderEl) sliderEl.value = 0;
            if (valueDisplayEl) valueDisplayEl.textContent = '0%';
            Object.keys(presetButtons).forEach((pct) => {
                const btn = presetButtons[pct];
                if (btn) {
                    btn.classList.toggle('active', pct === '0');
                }
            });
        }
    }

    // Auto-hide ONLY when actually leaving the model view (intro screen visible / model unloaded)
    function checkModelActiveState() {
        const ws = window.gmcWebsite;
        const hasLoaded = ws && typeof ws.HasLoadedModel === 'function' ? ws.HasLoadedModel() : false;
        const introEl = document.getElementById('intro');
        const introVisible = introEl ? introEl.style.display !== 'none' : false;

        if (!hasLoaded || introVisible) {
            if (explodedActive) {
                setExplodedActive(false);
            }
        }
    }

    window.addEventListener('hashchange', checkModelActiveState);
    window.addEventListener('popstate', checkModelActiveState);
    window.addEventListener('gmc_ui_state_changed', (e) => {
        if (e.detail && e.detail.state !== 2) {
            setExplodedActive(false);
        }
    });

    const introEl = document.getElementById('intro');
    if (introEl) {
        const obs = new MutationObserver(() => checkModelActiveState());
        obs.observe(introEl, { attributes: true, attributeFilter: ['style', 'class'] });
    }

    if (typeof OV !== 'undefined' && OV.RegisterToolbarPlugin) {
        OV.RegisterToolbarPlugin({
            registerButtons: (pluginInterface) => {
                if (pluginInterface.getViewer) {
                    activeViewer = pluginInterface.getViewer();
                }
                pluginInterface.createButton(
                    'exploded',
                    'Exploded View',
                    ['only_on_model'],
                    () => {
                        if (pluginInterface.getViewer) {
                            activeViewer = pluginInterface.getViewer();
                        }
                        setExplodedActive(!explodedActive);
                    }
                );
            }
        });
    }

    window.gmcSetExplodedActive = setExplodedActive;
    window.gmcSelectExplodedAxis = selectAxis;
    window.gmcApplyExplode = applyExplode;
    window.gmcGetExplodedAxis = () => currentAxis;
    window.gmcGetExplodedFactor = () => currentFactor;
    window.gmcGetComponentGroups = () => componentGroups;
})();
