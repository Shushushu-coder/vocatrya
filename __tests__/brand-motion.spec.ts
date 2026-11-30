import { mountVocatryaMotion } from "@/components/brand/motion";

describe("brand motion", () => {
  let svg: SVGSVGElement;
  let spin: SVGGElement;
  let reduced: boolean;
  let hidden: boolean;
  let intersect: (entries: Partial<IntersectionObserverEntry>[]) => void;
  let resize: (entries: Partial<ResizeObserverEntry>[]) => void;
  let mediaChange: () => void;
  let frames: Map<number, FrameRequestCallback>;
  let frameId: number;
  let now: number;
  let motion: ReturnType<typeof mountVocatryaMotion>;

  beforeEach(() => {
    reduced = hidden = false;
    frames = new Map(); frameId = now = 0;
    vi.spyOn(document, "hidden", "get").mockImplementation(() => hidden);
    vi.spyOn(performance, "now").mockImplementation(() => now);
    vi.spyOn(Math, "random").mockReturnValue(.5);
    vi.stubGlobal("requestAnimationFrame", (callback: FrameRequestCallback) => {
      frames.set(++frameId, callback); return frameId;
    });
    vi.stubGlobal("cancelAnimationFrame", (id: number) => frames.delete(id));
    vi.stubGlobal("matchMedia", () => ({
      get matches() { return reduced; },
      addEventListener: (_: string, fn: () => void) => { mediaChange = fn; },
      removeEventListener: vi.fn(),
    }));
    vi.stubGlobal("ResizeObserver", class {
      constructor(callback: typeof resize) { resize = callback; }
      observe() {} disconnect() {}
    });
    vi.stubGlobal("IntersectionObserver", class {
      constructor(callback: typeof intersect) { intersect = callback; }
      observe() {} disconnect() {}
    });
    svg = document.createElementNS("http://www.w3.org/2000/svg", "svg");
    svg.innerHTML = '<g data-spin=""><g><path/><path/><path/></g></g>';
    spin = svg.querySelector("[data-spin]")!;
    document.body.append(svg);
    svg.querySelectorAll("path").forEach((path, i) => {
      path.getBBox = () => ({ x: i * 30, y: i * 20, width: 20, height: 20 }) as DOMRect;
      path.getTotalLength = () => 100;
      path.getPointAtLength = value => ({ x: value, y: value / 2 }) as DOMPoint;
    });
    motion = mountVocatryaMotion(svg, "test");
    resize([{ contentRect: { width: 72 } as DOMRectReadOnly }]);
    intersect([{ isIntersecting: true }]);
  });
  afterEach(() => {
    motion.dispose(); svg.remove();
    vi.restoreAllMocks(); vi.unstubAllGlobals();
  });
  function step(ms = 16) {
    now += ms;
    const pending = [...frames.values()];
    frames.clear(); pending.forEach(callback => callback(now));
  }
  function advance(ms: number) { for (let t = 0; t < ms; t += 16) step(); }
  const paths = () => [...svg.querySelectorAll<SVGPathElement>("path")];
  const rotation = () => spin.getAttribute("transform") || "";

  it("sleeps between idle events instead of keeping a continuous animation frame", () => {
    step();
    expect(frames.size).toBe(0);
    expect(paths().every(path => !path.style.transform && !path.style.fill)).toBe(true);
  });

  it("plays one click twist around the frozen core and returns to master", () => {
    step();
    motion.twist();
    advance(100);
    expect(rotation()).toBe("");
    advance(50);
    expect(rotation()).toContain("rotate(");
    expect(rotation()).toContain("69 79");
    advance(620);
    expect(rotation()).toBe("");
    expect(paths().every(path => !path.style.transform && !path.style.fill)).toBe(true);
  });

  it("allows at most one queued rotation on repeated clicks", () => {
    step();
    motion.twist();
    advance(150);
    motion.twist();
    advance(250);
    motion.twist();
    advance(350);
    expect(rotation()).toBe("");
    expect(paths().every(path => !path.style.transform && !path.style.fill)).toBe(true);
  });

  it("keeps a resize with unchanged motion capabilities from interrupting twist", () => {
    step();
    motion.twist();
    advance(150);
    const before = rotation();
    expect(before).not.toBe("");
    resize([{ contentRect: { width: 64 } as DOMRectReadOnly }]);
    expect(rotation()).toBe(before);
    advance(32);
    expect(rotation()).not.toBe("");
  });

  it("clears motion offscreen and does not replay it when visible again", () => {
    step();
    motion.twist();
    advance(150);
    expect(rotation()).not.toBe("");
    intersect([{ isIntersecting: false }]);
    expect(rotation()).toBe("");
    expect(frames.size).toBe(0);
    expect(paths().every(path => !path.style.transform && !path.style.fill)).toBe(true);
    intersect([{ isIntersecting: true }]);
    step(); advance(700);
    expect(rotation()).toBe("");
    expect(paths().every(path => !path.style.transform && !path.style.fill)).toBe(true);
  });

  it("is completely static in reduced motion", () => {
    step(); reduced = true; mediaChange();
    motion.twist(); advance(800);
    expect(rotation()).toBe("");
    expect(frames.size).toBe(0);
    expect(paths().every(path => !path.style.transform && !path.style.fill)).toBe(true);
  });

  it("pauses while hidden and cleans up on disposal", () => {
    step();
    motion.twist(); advance(150);
    hidden = true; document.dispatchEvent(new Event("visibilitychange"));
    expect(frames.size).toBe(0);
    expect(rotation()).toBe("");
    motion.dispose();
    expect(svg.querySelector("defs")).toBeNull();
    expect(rotation()).toBe("");
  });
});
