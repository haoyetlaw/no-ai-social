const goodbyes = new Set();
/** Runs `fn` just before logging out, while the server still knows who's asking. */
export const onSignOut = (fn) => goodbyes.add(fn);
export const sayGoodbye = () => Promise.allSettled([...goodbyes].map((fn) => fn()));
