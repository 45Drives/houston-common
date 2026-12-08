<template>
  <div ref="canvasParent" class="overflow-hidden relative">
    <div
      class="absolute inset-0 pointer-events-none flex flex-col items-center justify-center transition-opacity ease-out duration-1000 z-10"
      :class="[showLoading ? 'opacity-100' : 'opacity-0']"
    >
      <div
        class="inline-flex flex-col items-center justify-center gap-2 bg-default p-2 rounded-md w-1/2"
      >
        <div class="text-default text-sm text-center">
          {{ loadingText }}
        </div>
        <ProgressBar :percent="loadingPercent" class="w-full rounded-md" />
      </div>
    </div>
  </div>
</template>

<script setup lang="ts">
import {
  useTemplateRef,
  onBeforeUnmount,
  watchEffect,
  type WatchHandle,
  onMounted,
  reactive,
  ref,
  watch,
} from "vue";
import { Server, type DriveSlot } from "@45drives/houston-common-lib";

import { useDarkModeState } from "@/composables";

import { ProgressBar } from "@/components";

const props = withDefaults(
  defineProps<{
    server?: Server;
    enableSelection: boolean;
    enableRotate: boolean;
    enablePan: boolean;
    enableZoom: boolean;
    driveViewZoomMargin?: number;
    initialViewZoomMargin?: number;
  }>(),
  {
    server: () => new Server(),
    enableSelection: false,
    enableRotate: false,
    enablePan: false,
    enableZoom: false,
    // Left undefined so the per-chassis values in the model LUT win unless a caller overrides.
    driveViewZoomMargin: undefined,
    initialViewZoomMargin: undefined,
  }
);

let unmountCallback: (() => void) | undefined = undefined;

const showLoading = ref(true);
const loadingText = ref("Loading...");
const loadingPercent = ref(0);

const canvasParent = useTemplateRef<HTMLDivElement>("canvasParent");

const selectedDriveSlots = defineModel<DriveSlot[]>("selectedDriveSlots", { default: () => [] });

const driveSlots = defineModel<DriveSlot[]>("driveSlots", { default: () => [] });

const modelSupported = defineModel<boolean>("modelSupported", { default: () => false });

const detectedServerModel = defineModel<string>("serverModel", { default: () => "" });

const darkMode = useDarkModeState();

type AnyServerView = {
  start(parent: HTMLElement): void;
  stop(): void;
  setView(view: "InitialView" | "DriveView"): Promise<void>;
  revealDrives(): Promise<void>;
  hideDrives(): Promise<void>;
  setBackground(bg: number): void;
  setDriveSlotInfo(slots: DriveSlot[]): Promise<void> | void;
  setSlotHighlights(flag: any, ids: string[], value?: boolean): Promise<void> | void;
  setZoomMargins?(opts: { driveView?: number; initialView?: number }): void;
  setLighting?(opts: { exposure?: number; environmentIntensity?: number }): void;
  getViewDefaults?(): {
    driveViewZoomMargin: number;
    initialViewZoomMargin: number;
    exposure: number;
    environmentIntensity: number;
  };
  getChassisDriveSlots?(): Promise<{ slotId: string; driveType: string }[]>;
  addEventListener(type: "selectionchange", cb: (e: any) => void): void;
  enableSelection: boolean;
  enableRotate: boolean;
  enablePan: boolean;
  enableZoom: boolean;
  onLoadingStart?: (s: string, l: number, t: number) => void;
  onLoadingProgress?: (s: string, l: number, t: number) => void;
  onLoadingEnd?: (s: string, l: number, t: number) => void;
  setBanner?(text: string): void;
};

const serverView = Promise.all([
  import("./ServerView"),
  import("@/components/ServerView/assets"),
  props.server.getServerModel(),
]).then(async ([svMod, assetsMod, serverModelPromise]) => {
  const [{ ServerView }, { supportsChassisModel }] = [svMod, assetsMod];
  // Without a readable server_info.json the model is unknown; show the generic view instead of hanging.
  const modelNumber = await serverModelPromise.match(
    (model) => model,
    (err) => {
      console.warn("[DiskCanvas] Could not read server model, using generic view:", err);
      return "";
    }
  );
  detectedServerModel.value = modelNumber;

  const watchHandles: WatchHandle[] = [];
  let view: AnyServerView;
  let hideLoadingTimeout: ReturnType<typeof setTimeout> | undefined;

  const wireLoading = (sv: AnyServerView) => {
    sv.onLoadingStart = (status, loaded, total) => {
      clearTimeout(hideLoadingTimeout);
      showLoading.value = true;
      loadingText.value = `${status} (${loaded}/${total})`;
      loadingPercent.value = Math.round((loaded / total) * 100);
    };
    sv.onLoadingProgress = (status, loaded, total) => {
      clearTimeout(hideLoadingTimeout);
      showLoading.value = true;
      loadingText.value = `${status} (${loaded}/${total})`;
      loadingPercent.value = Math.round((loaded / total) * 100);
    };
    sv.onLoadingEnd = (status) => {
      clearTimeout(hideLoadingTimeout);
      hideLoadingTimeout = setTimeout(() => (showLoading.value = false), 1000);
      loadingText.value = status;
      loadingPercent.value = 100;
    };
  };

  let usedFallback = false;

  try {
    if (supportsChassisModel?.(modelNumber)) {
      view = new ServerView(modelNumber) as unknown as AnyServerView;
      modelSupported.value = true;
    } else {
      const { FallbackServerView } = await import("./ServerView/FallbackServerView");
      const fb = new FallbackServerView();
      fb.setBanner?.(
        `3D model not found for ${modelNumber || "this server"} (coming soon). Rendering generic view for now.`
      );
      view = fb;
      usedFallback = true;
    }
  } catch (e) {
    console.warn("[DiskCanvas] Falling back to generic view:", e);
    const { FallbackServerView } = await import("./ServerView/FallbackServerView");
    const fb = new FallbackServerView();
    fb.setBanner?.(
      `3D model not found for ${modelNumber || "this server"} (coming soon). Rendering generic view for now.`
    );
    view = fb;
    usedFallback = true;
  }

  wireLoading(view);

  // Selection handler compatible with both implementations
  view.addEventListener("selectionchange", (e: any) => {
    const comps = Array.isArray(e?.components) ? e.components : [];
    selectedDriveSlots.value = comps
      .map((c: any) => c?.driveSlot)
      .filter((x: any): x is DriveSlot => !!x);
  });

  const liveDriveSlotsHandle = props.server.setupLiveDriveSlotInfo((slots) => {
    driveSlots.value = slots;
    view.setDriveSlotInfo(slots);
  });

  watchHandles.push(
    watchEffect(() => {
      if (!canvasParent.value) return;
      view.start(canvasParent.value);
      view
        .setView("InitialView")
        .then(() => new Promise((r) => setTimeout(r, 1000)))
        .then(() => {
          view.revealDrives?.();
          view.setView("DriveView");
        });
    })
  );

  watchHandles.push(
    watchEffect(() => {
      view.enableSelection = props.enableSelection;
      view.enableRotate = props.enableRotate;
      view.enablePan = props.enablePan;
      view.enableZoom = props.enableZoom;
    })
  );

  watchHandles.push(
    watchEffect(() => {
      // Lighter than the surrounding panel so black powdercoat chassis stay visible.
      view.setBackground(darkMode.value ? 0x4a4a4f : 0xffffff);
    })
  );

  watchHandles.push(
    watchEffect(() => {
      view.setZoomMargins?.({
        driveView: props.driveViewZoomMargin,
        initialView: props.initialViewZoomMargin,
      });
    })
  );

  unmountCallback = () => {
    liveDriveSlotsHandle.stop();
    view.stop();
    for (const wh of watchHandles) wh.stop();
  };

  return view;
});



defineExpose({
  serverView,
});

onBeforeUnmount(() => {
  unmountCallback?.();
});
</script>
