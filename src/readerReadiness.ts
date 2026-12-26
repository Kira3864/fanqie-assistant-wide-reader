export async function withDeadline<T>(task: Promise<T>, ms: number): Promise<T> {
    let timer: ReturnType<typeof setTimeout> | undefined
    try {
        return await Promise.race([task, new Promise<never>((_, reject) => {
            timer = setTimeout(() => reject(new Error('Reader request timed out')), ms)
        })])
    } finally {
        clearTimeout(timer)
    }
}

export async function waitForReaderContent(active: () => boolean, requireText = false) {
    for (let i = 0; i < 50 && active(); i++) {
        const node = document.querySelector<HTMLElement>('.muye-reader-content:not(.fqa)')
        if (node && (!requireText || node.querySelector('p') && node.textContent?.trim())) return node
        await new Promise(resolve => setTimeout(resolve, 100))
    }
    return null
}
