import { useEffect, useRef, useState } from 'react';

let delimiter = ' ';
const COMMIT_MS = 50;
const CATCH_UP_TICKS = 60;

export function useAnimatedText(text: string, shouldAnimate = true) {
    const [cursor, setCursor] = useState(0);
    const [isAnimationComplete, setIsAnimationComplete] = useState(!shouldAnimate);
    const cursorRef = useRef(0);
    const textRef = useRef(text);
    const prevTextRef = useRef(text);
    const completeRef = useRef(!shouldAnimate);

    textRef.current = text;

    if (prevTextRef.current !== text) {
        const previous = prevTextRef.current;
        prevTextRef.current = text;
        if (shouldAnimate && !text.startsWith(previous)) {
            cursorRef.current = 0;
            completeRef.current = false;
            setCursor(0);
            setIsAnimationComplete(false);
        }
    }

    useEffect(() => {
        if (!shouldAnimate) {
            const wordCount = textRef.current.split(delimiter).length;
            cursorRef.current = wordCount;
            completeRef.current = true;
            setCursor(wordCount);
            setIsAnimationComplete(true);
            return;
        }

        let timer = 0;
        let stopped = false;

        const tick = () => {
            if (stopped) return;
            const words = textRef.current.split(delimiter);
            const target = words.length;
            const current = cursorRef.current;

            if (current >= target) {
                if (!completeRef.current) {
                    completeRef.current = true;
                    setCursor(target);
                    setIsAnimationComplete(true);
                }
                timer = window.setTimeout(tick, COMMIT_MS);
                return;
            }

            const remaining = target - current;
            const step = Math.max(1, Math.ceil(remaining / CATCH_UP_TICKS));
            const next = Math.min(target, current + step);
            cursorRef.current = next;
            const done = next >= target;
            completeRef.current = done;
            setCursor(next);
            setIsAnimationComplete(done);
            timer = window.setTimeout(tick, COMMIT_MS);
        };

        timer = window.setTimeout(tick, COMMIT_MS);
        return () => {
            stopped = true;
            window.clearTimeout(timer);
        };
    }, [shouldAnimate]);

    if (!shouldAnimate) {
        return { text, isAnimationComplete: true };
    }

    const wordArray = text.split(delimiter);
    const displayedWords = cursor >= wordArray.length ? wordArray : wordArray.slice(0, cursor);

    return {
        text: displayedWords.join(delimiter),
        isAnimationComplete: cursor >= wordArray.length,
    };
}
