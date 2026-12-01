import { lstat, readFile, readdir } from 'node:fs/promises'
import { basename, join, resolve } from 'node:path'
import { decodePack, DEFAULT_PACK_LIMITS, parsePackObjectName } from '../js/sync-v3/codec.js'
import { findSlotConflicts } from '../js/sync-v3/engine.js'
import { isDeletionWitness } from '../js/sync-v3/compactor.js'
import { joinPackMaps } from '../js/sync-v3/kernel.js'

async function* files(path) {
    const stat = await lstat(path)
    if (stat.isSymbolicLink()) throw new Error('Symbolic links are excluded from pack inspection')
    if (stat.isFile()) {
        yield path
        return
    }
    if (!stat.isDirectory()) throw new Error('Expected a .pack file or directory')
    for (const entry of (await readdir(path, { withFileTypes: true })).sort((a, b) => a.name.localeCompare(b.name))) {
        if (entry.isDirectory() || entry.isFile() && entry.name.endsWith('.pack')) yield* files(join(path, entry.name))
    }
}

async function inspect(path) {
    const packs = []
    const errors = []
    for await (const file of files(path)) {
        try {
            const name = basename(file)
            const stat = await lstat(file)
            if (stat.size > DEFAULT_PACK_LIMITS.maxCompressedBytes) throw new Error('Pack exceeds size limit')
            const pack = await decodePack(await readFile(file), {
                fileNameHint: parsePackObjectName(name) ? name : undefined
            })
            packs.push({ file, ...pack })
        } catch (error) {
            errors.push({ file, code: error.code || error.name, error: error.message })
        }
    }
    const groups = new Map()
    for (const pack of packs) {
        const h = pack.header
        const key = JSON.stringify([h.libraryId, h.epoch, h.lane, h.schemaMajor, h.schemaMinor])
        if (!groups.has(key)) groups.set(key, [])
        groups.get(key).push(pack)
    }
    const dominance = []
    const equivocations = []
    const quarantined = new Set()
    for (const group of groups.values()) {
        const streams = findSlotConflicts(group.map(pack => ({ ...pack.header, sha256: pack.sha256 })))
        for (const stream of streams) quarantined.add(stream)
        const conflicts = joinPackMaps(group.map(pack => pack.stateMap), { quarantineOnEquivocation: true }).equivocations
        equivocations.push(...conflicts.map(conflict => ({ scope: group[0].header.lane, ...conflict })))
        for (const witness of group) for (const candidate of group) {
            if (isDeletionWitness(witness, candidate, streams)) dominance.push({ witness: witness.file, candidate: candidate.file })
        }
    }
    return {
        packs: packs.map(({ stateMap, ...pack }) => ({ ...pack, entities: Object.fromEntries(stateMap) })),
        dominance, quarantinedStreams: [...quarantined].sort(), equivocations, errors
    }
}

if (process.argv.length !== 3) {
    console.error('Usage: node scripts/inspect-sync-pack.mjs <pack-or-directory>')
    process.exitCode = 2
} else {
    try {
        const result = await inspect(resolve(process.argv[2]))
        console.log(JSON.stringify(result, null, 2))
        if (result.errors.length) process.exitCode = 1
    } catch (error) {
        console.error(error.message)
        process.exitCode = 1
    }
}
