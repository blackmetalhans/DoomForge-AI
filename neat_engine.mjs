/**
 * NEAT Engine v2.0 (NeuroEvolution of Augmenting Topologies)
 * Implementación nativa en JavaScript ES Modules, Zero-Dependencies, Bare-Metal.
 *
 * Mejoras v4.0 (DoomForge AI):
 * 1. Nodo Bias fijo (valor = 1.0) para permitir umbrales de activación y giros sostenidos.
 * 2. Capas en coma flotante (Floating-Point Layers: input/bias=0.0, hidden=(in+out)/2, output=1.0)
 *    que garantizan grafos acíclicos O(1) y ordenamiento topológico exacto en activate().
 * 3. Semilla heurística opcional ("Smart Seed") en una fracción de la población inicial
 *    para acelerar convergencia evasiva anti-murallas + SR40/SR50 sin perder diversidad evolutiva.
 * 4. Serialización/Deserialización completa (toJSON / fromJSON) para reanudar checkpoints.
 */

function tanh(x) {
    return Math.tanh(x);
}

function randomClamped() {
    return Math.random() * 2 - 1;
}

export class InnovationTracker {
    constructor() {
        this.currentInnovation = 1;
        this.currentNodeId = 1;
        this.history = new Map();      // "inNode:outNode" -> innovationId
        this.splitHistory = new Map(); // "connInnov" -> hiddenNodeId
    }

    getInnovation(inNode, outNode) {
        const key = `${inNode}:${outNode}`;
        if (this.history.has(key)) {
            return this.history.get(key);
        }
        const id = this.currentInnovation++;
        this.history.set(key, id);
        return id;
    }

    getSplitNodeId(connInnovation) {
        if (this.splitHistory.has(connInnovation)) {
            return this.splitHistory.get(connInnovation);
        }
        const id = this.currentNodeId++;
        this.splitHistory.set(connInnovation, id);
        return id;
    }

    getNextNodeId() {
        return this.currentNodeId++;
    }
}

export class ConnectionGene {
    constructor(inNode, outNode, weight, enabled, innovation) {
        this.inNode = inNode;
        this.outNode = outNode;
        this.weight = weight;
        this.enabled = enabled;
        this.innovation = innovation;
    }

    clone() {
        return new ConnectionGene(this.inNode, this.outNode, this.weight, this.enabled, this.innovation);
    }
}

export class NodeGene {
    constructor(id, type, layer = 0.5) {
        this.id = id;
        this.type = type; // 'input' | 'bias' | 'hidden' | 'output'
        this.layer = layer;
    }

    clone() {
        return new NodeGene(this.id, this.type, this.layer);
    }
}

export class Genome {
    constructor() {
        this.nodes = new Map(); // id -> NodeGene
        this.connections = [];  // Array<ConnectionGene>
        this.fitness = 0;
        this.adjustedFitness = 0;
    }

    clone() {
        const copy = new Genome();
        for (const [id, node] of this.nodes) {
            copy.nodes.set(id, node.clone());
        }
        copy.connections = this.connections.map(c => c.clone());
        copy.fitness = this.fitness;
        copy.adjustedFitness = this.adjustedFitness;
        return copy;
    }

    mutateWeights(perturbRate = 0.82, replaceRate = 0.08, step = 0.22) {
        for (const conn of this.connections) {
            const r = Math.random();
            if (r < replaceRate) {
                conn.weight = randomClamped() * 2.0;
            } else if (r < perturbRate) {
                conn.weight += randomClamped() * step;
                if (conn.weight > 4.5) conn.weight = 4.5;
                if (conn.weight < -4.5) conn.weight = -4.5;
            }
        }
    }

    mutateToggleConnection() {
        if (this.connections.length === 0) return;
        const conn = this.connections[Math.floor(Math.random() * this.connections.length)];
        conn.enabled = !conn.enabled;
    }

    mutateAddConnection(tracker) {
        const nodeList = Array.from(this.nodes.values());
        if (nodeList.length < 2) return;

        for (let tries = 0; tries < 25; tries++) {
            const nodeA = nodeList[Math.floor(Math.random() * nodeList.length)];
            const nodeB = nodeList[Math.floor(Math.random() * nodeList.length)];

            if (nodeA.id === nodeB.id) continue;
            if (Math.abs(nodeA.layer - nodeB.layer) < 1e-6) continue; // Evita ciclos y conexiones intra-capa O(1)

            const inGene = nodeA.layer < nodeB.layer ? nodeA : nodeB;
            const outGene = nodeA.layer < nodeB.layer ? nodeB : nodeA;

            if (outGene.type === 'input' || outGene.type === 'bias') continue;
            if (inGene.type === 'output') continue;

            const exists = this.connections.some(c => c.inNode === inGene.id && c.outNode === outGene.id);
            if (!exists) {
                const innov = tracker.getInnovation(inGene.id, outGene.id);
                this.connections.push(new ConnectionGene(inGene.id, outGene.id, randomClamped() * 0.5, true, innov));
                return;
            }
        }
    }

    mutateAddNode(tracker) {
        const activeConns = this.connections.filter(c => c.enabled);
        if (activeConns.length === 0) return;

        const conn = activeConns[Math.floor(Math.random() * activeConns.length)];
        const inGene = this.nodes.get(conn.inNode);
        const outGene = this.nodes.get(conn.outNode);
        if (!inGene || !outGene) return;

        conn.enabled = false;

        let newNodeId = tracker.getSplitNodeId(conn.innovation);
        while (this.nodes.has(newNodeId)) {
            newNodeId = tracker.getNextNodeId();
        }

        const midLayer = (inGene.layer + outGene.layer) * 0.5;
        this.nodes.set(newNodeId, new NodeGene(newNodeId, 'hidden', midLayer));

        const innov1 = tracker.getInnovation(conn.inNode, newNodeId);
        this.connections.push(new ConnectionGene(conn.inNode, newNodeId, 1.0, true, innov1));

        const innov2 = tracker.getInnovation(newNodeId, conn.outNode);
        this.connections.push(new ConnectionGene(newNodeId, conn.outNode, conn.weight, true, innov2));
    }

    static compatibilityDistance(g1, g2, c1 = 1.0, c2 = 1.0, c3 = 0.4) {
        let matching = 0;
        let disjoint = 0;
        let excess = 0;
        let weightDiffSum = 0;

        let maxInnov1 = 0;
        for (let i = 0; i < g1.connections.length; i++) {
            if (g1.connections[i].innovation > maxInnov1) maxInnov1 = g1.connections[i].innovation;
        }
        let maxInnov2 = 0;
        for (let i = 0; i < g2.connections.length; i++) {
            if (g2.connections[i].innovation > maxInnov2) maxInnov2 = g2.connections[i].innovation;
        }
        const maxThreshold = Math.min(maxInnov1, maxInnov2);

        const map1 = new Map();
        for (let i = 0; i < g1.connections.length; i++) map1.set(g1.connections[i].innovation, g1.connections[i]);
        const map2 = new Map();
        for (let i = 0; i < g2.connections.length; i++) map2.set(g2.connections[i].innovation, g2.connections[i]);

        const allInnovations = new Set([...map1.keys(), ...map2.keys()]);
        for (const innov of allInnovations) {
            const has1 = map1.has(innov);
            const has2 = map2.has(innov);
            if (has1 && has2) {
                matching++;
                weightDiffSum += Math.abs(map1.get(innov).weight - map2.get(innov).weight);
            } else if (innov > maxThreshold) {
                excess++;
            } else {
                disjoint++;
            }
        }

        const N = Math.max(1, Math.max(g1.connections.length, g2.connections.length));
        const avgWeightDiff = matching > 0 ? weightDiffSum / matching : 0;
        return (c1 * excess / N) + (c2 * disjoint / N) + (c3 * avgWeightDiff);
    }

    static crossover(parentA, parentB) {
        const [fitParent, weakParent] = parentA.fitness >= parentB.fitness ? [parentA, parentB] : [parentB, parentA];
        const child = new Genome();

        for (const [id, node] of fitParent.nodes) {
            child.nodes.set(id, node.clone());
        }

        const weakMap = new Map();
        for (let i = 0; i < weakParent.connections.length; i++) {
            weakMap.set(weakParent.connections[i].innovation, weakParent.connections[i]);
        }

        for (const fitConn of fitParent.connections) {
            if (weakMap.has(fitConn.innovation)) {
                const weakConn = weakMap.get(fitConn.innovation);
                const chosen = Math.random() < 0.5 ? fitConn : weakConn;
                const gene = chosen.clone();
                // Si alguno estaba deshabilitado, 75% de chance de mantenerlo deshabilitado (paper Stanley 2002)
                if (!fitConn.enabled || !weakConn.enabled) {
                    gene.enabled = Math.random() >= 0.75;
                }
                child.connections.push(gene);
            } else {
                child.connections.push(fitConn.clone());
            }
        }

        return child;
    }
}

/**
 * Red Neuronal Feed-Forward ordenada topológicamente por Floating-Point Layers.
 */
export class NeuralNetwork {
    constructor(genome) {
        this.nodes = new Map();
        this.inputIds = [];
        this.biasId = null;
        this.outputIds = [];
        this.evalOrder = [];

        for (const [id, gene] of genome.nodes) {
            const layer = gene.layer !== undefined
                ? gene.layer
                : (gene.type === 'input' || gene.type === 'bias' ? 0.0 : (gene.type === 'output' ? 1.0 : 0.5));
            const node = { id, type: gene.type, layer, value: gene.type === 'bias' ? 1.0 : 0.0, inputs: [] };
            this.nodes.set(id, node);
            if (gene.type === 'input') this.inputIds.push(id);
            else if (gene.type === 'bias') this.biasId = id;
            else if (gene.type === 'output') this.outputIds.push(id);
        }

        this.inputIds.sort((a, b) => a - b);
        this.outputIds.sort((a, b) => a - b);

        for (const conn of genome.connections) {
            if (!conn.enabled) continue;
            const target = this.nodes.get(conn.outNode);
            const source = this.nodes.get(conn.inNode);
            if (target && source) {
                target.inputs.push({ source, weight: conn.weight });
            }
        }

        // Orden topológico estricto por layer ascendente (hidden antes que output siempre)
        this.evalOrder = Array.from(this.nodes.values())
            .filter(n => n.type !== 'input' && n.type !== 'bias')
            .sort((a, b) => a.layer - b.layer);

        this.outputBuffer = new Float32Array(this.outputIds.length);
    }

    activate(inputValues) {
        for (let i = 0; i < this.inputIds.length; i++) {
            this.nodes.get(this.inputIds[i]).value = inputValues[i] || 0.0;
        }
        if (this.biasId !== null) {
            this.nodes.get(this.biasId).value = 1.0;
        }

        for (let i = 0; i < this.evalOrder.length; i++) {
            const node = this.evalOrder[i];
            let sum = 0.0;
            const ins = node.inputs;
            for (let j = 0; j < ins.length; j++) {
                sum += ins[j].source.value * ins[j].weight;
            }
            node.value = tanh(sum);
        }

        for (let i = 0; i < this.outputIds.length; i++) {
            this.outputBuffer[i] = this.nodes.get(this.outputIds[i]).value;
        }
        return this.outputBuffer;
    }
}

export class Species {
    constructor(representative) {
        this.representative = representative.clone();
        this.members = [representative];
        this.bestFitness = 0;
        this.staleness = 0;
    }

    add(genome) {
        this.members.push(genome);
    }

    sort() {
        this.members.sort((a, b) => b.fitness - a.fitness);
        if (this.members.length > 0) {
            if (this.members[0].fitness > this.bestFitness) {
                this.bestFitness = this.members[0].fitness;
                this.staleness = 0;
            } else {
                this.staleness++;
            }
            this.representative = this.members[0].clone();
        }
    }
}

export class Population {
    constructor(size, inputCount, outputCount, options = {}) {
        this.size = size;
        this.inputCount = inputCount;
        this.outputCount = outputCount;
        this.tracker = new InnovationTracker();
        this.generation = 1;
        this.genomes = [];
        this.species = [];
        this.compatibilityThreshold = options.compatibilityThreshold || 1.6;
        this.mutationBoost = 1.0;
        this.bestGenome = null;
        this.bestFitness = -Infinity;

        this.initBaseGenomes(options.smartSeed !== false);
    }

    initBaseGenomes(useSmartSeed = true) {
        const biasNodeId = this.inputCount + 1;
        const firstOutputId = this.inputCount + 2;

        // Reservar IDs base en tracker
        for (let i = 0; i < this.inputCount + 1 + this.outputCount; i++) {
            this.tracker.getNextNodeId();
        }

        for (let g = 0; g < this.size; g++) {
            const genome = new Genome();

            for (let i = 1; i <= this.inputCount; i++) {
                genome.nodes.set(i, new NodeGene(i, 'input', 0.0));
            }
            genome.nodes.set(biasNodeId, new NodeGene(biasNodeId, 'bias', 0.0));

            for (let o = 0; o < this.outputCount; o++) {
                const outId = firstOutputId + o;
                genome.nodes.set(outId, new NodeGene(outId, 'output', 1.0));
            }

            // Semilla híbrida: 35% de la población nace con reflejos instintivos de navegación
            // (avanzar, apuntar a sin(relAngle) y esquivar gradiente Lidar) + ruido para evolución rápida
            const isSeeded = useSmartSeed && this.inputCount >= 15 && this.outputCount >= 4 && g < Math.ceil(this.size * 0.35);

            const allSources = [];
            for (let i = 1; i <= this.inputCount; i++) allSources.push(i);
            allSources.push(biasNodeId);

            for (const srcId of allSources) {
                for (let o = 0; o < this.outputCount; o++) {
                    const outId = firstOutputId + o;
                    const innov = this.tracker.getInnovation(srcId, outId);
                    let w = randomClamped() * 0.6;

                    if (isSeeded) {
                        w = randomClamped() * 0.18;
                        // o=0: forward, o=1: strafe, o=2: turn, o=3: use
                        if (o === 0) {
                            if (srcId === biasNodeId) w += 1.35; // empuje adelante base
                            if (srcId === 3) w += 0.65;          // cos(relAngle): acelerar si mira al objetivo
                            if (srcId === 11) w -= 1.10;         // lidarProx[3] (0° frente): frenar/recular si está pegado a muro
                        } else if (o === 1) {
                            if (srcId === 15) w += 1.25;         // gradiente izq-der -> strafe hacia lado despejado (SR40/SR50)
                            if (srcId === 2) w -= 0.45;          // sin(relAngle) -> strafe coordinado en curva
                        } else if (o === 2) {
                            if (srcId === 2) w += 1.85;          // sin(relAngle) -> girar directo hacia el waypoint
                            if (srcId === 15) w -= 1.15;         // gradiente lidar -> doblar lejos del muro cercano
                        } else if (o === 3) {
                            if (srcId === 7) w += 1.60;          // useHint -> activar puertas/switches cercanos
                            if (srcId === biasNodeId) w -= 0.45; // apagado cuando no hay puerta
                        }
                    }

                    genome.connections.push(new ConnectionGene(srcId, outId, w, true, innov));
                }
            }

            this.genomes.push(genome);
        }
    }

    speciate() {
        for (const s of this.species) {
            s.members = [];
        }

        for (const genome of this.genomes) {
            let placed = false;
            for (const s of this.species) {
                if (Genome.compatibilityDistance(genome, s.representative) < this.compatibilityThreshold) {
                    s.add(genome);
                    placed = true;
                    break;
                }
            }
            if (!placed) {
                this.species.push(new Species(genome));
            }
        }

        this.species = this.species.filter(s => s.members.length > 0);

        // Ajuste dinámico suave de umbral para mantener entre 3 y 8 especies
        if (this.species.length < 3) this.compatibilityThreshold = Math.max(0.5, this.compatibilityThreshold - 0.1);
        else if (this.species.length > 8) this.compatibilityThreshold += 0.15;
    }

    epoch() {
        this.speciate();

        for (const s of this.species) {
            s.sort();
            for (const g of s.members) {
                g.adjustedFitness = Math.max(0.0001, g.fitness / s.members.length);
            }
        }

        for (const g of this.genomes) {
            if (g.fitness > this.bestFitness) {
                this.bestFitness = g.fitness;
                this.bestGenome = g.clone();
            }
        }

        const newGenomes = [];
        if (this.bestGenome) {
            newGenomes.push(this.bestGenome.clone());
        }

        // Campeón de la especie más fuerte también pasa intacto
        this.species.sort((a, b) => b.bestFitness - a.bestFitness);
        if (this.species.length > 1 && this.species[1].members.length > 0 && newGenomes.length < this.size) {
            newGenomes.push(this.species[1].members[0].clone());
        }

        const activeSpecies = this.species.filter((s, idx) => idx < 2 || s.staleness <= 12);
        const totalSpeciesFitness = activeSpecies.reduce((sum, s) => {
            return sum + s.members.reduce((subSum, m) => subSum + m.adjustedFitness, 0);
        }, 0) || 1.0;

        const stepSize = 0.24 * this.mutationBoost;
        const addConnRate = Math.min(0.25, 0.08 * this.mutationBoost);
        const addNodeRate = Math.min(0.15, 0.04 * this.mutationBoost);

        const targetRemaining = this.size - newGenomes.length;
        for (const s of activeSpecies) {
            // Supervivencia del top 50% de cada especie para reproducción
            const survivors = s.members.slice(0, Math.max(1, Math.ceil(s.members.length * 0.5)));
            const speciesFitness = s.members.reduce((sum, m) => sum + m.adjustedFitness, 0);
            const offspringCount = Math.floor((speciesFitness / totalSpeciesFitness) * targetRemaining);

            for (let i = 0; i < offspringCount; i++) {
                if (newGenomes.length >= this.size) break;

                const parentA = this.selectParent(survivors);
                let child;
                if (Math.random() < 0.75 && survivors.length > 1) {
                    const parentB = this.selectParent(survivors);
                    child = Genome.crossover(parentA, parentB);
                } else {
                    child = parentA.clone();
                }

                child.mutateWeights(0.82, 0.08 * this.mutationBoost, stepSize);
                if (Math.random() < addConnRate) child.mutateAddConnection(this.tracker);
                if (Math.random() < addNodeRate) child.mutateAddNode(this.tracker);
                if (Math.random() < 0.02) child.mutateToggleConnection();

                newGenomes.push(child);
            }
        }

        while (newGenomes.length < this.size) {
            const pool = this.species[0]?.members || this.genomes;
            const parent = this.selectParent(pool);
            const clone = parent.clone();
            clone.mutateWeights(0.88, 0.15 * this.mutationBoost, stepSize * 1.25);
            if (Math.random() < addConnRate) clone.mutateAddConnection(this.tracker);
            newGenomes.push(clone);
        }

        this.genomes = newGenomes;
        this.generation++;
    }

    selectParent(members) {
        const a = members[Math.floor(Math.random() * members.length)];
        const b = members[Math.floor(Math.random() * members.length)];
        return a.fitness >= b.fitness ? a : b;
    }

    toJSON() {
        return {
            generation: this.generation,
            inputCount: this.inputCount,
            outputCount: this.outputCount,
            bestFitness: this.bestFitness,
            bestGenome: this.bestGenome ? {
                nodes: Array.from(this.bestGenome.nodes.values()),
                connections: this.bestGenome.connections
            } : null
        };
    }
}
