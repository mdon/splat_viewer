defmodule SplatViewer.Components do
  @moduledoc """
  The `<.splat_viewer />` component.

      <.splat_viewer src={~p"/scans/room.sog"} height="500px" />

  Everything the browser needs travels as data attributes on a single element,
  which the `SplatViewer` hook reads on mount. That is deliberate: it means the
  viewer survives a LiveView patch that re-renders the element's attributes
  without re-mounting it, and it means the server never has to push a message
  to get the viewer started.

  ## Validation happens here

  Options are checked in Elixir rather than in the hook. A bad `:camera` is a
  compile-or-render-time error with a message naming what was wrong; the same
  mistake caught in JavaScript is a console warning nobody sees, on a page that
  renders an empty grey box. Anything that can be rejected before it crosses
  into the browser is rejected here.
  """

  use Phoenix.Component

  alias SplatViewer.Camera

  @doc """
  Renders a Gaussian splat.

  ## Attributes

  `:src` is the only required one. Point it at a `.sog` file — the compressed
  format `splat_tools` produces, roughly 45× smaller than the PLY a trainer
  emits. A `.ply` will load, and on a real capture it will cost your visitor a
  hundred megabytes to do it.

  ## Examples

      <.splat_viewer src={~p"/scans/room.sog"} />

      <.splat_viewer
        src={~p"/scans/room.sog"}
        camera={@scan.camera}
        height="600px"
        autorotate
        class="rounded-lg shadow"
      />

  ## Sizing

  `:height` sets the element's height directly. For a responsive box, leave it
  alone and use `:class` with an aspect-ratio utility — the canvas fills its
  container and follows it through a `ResizeObserver`, so either works.
  """
  attr(:src, :string, required: true, doc: "URL of the .sog (or .ply) file to display")

  attr(:id, :string,
    default: nil,
    doc: "DOM id; generated from the src when omitted, which is enough when there is one per page"
  )

  attr(:camera, :any,
    default: nil,
    doc: """
    Starting viewpoint — a `SplatViewer.Camera`, or a map with `position`,
    `target` and optionally `fov`. Without one the viewer frames the scene's
    bounding box, which is a guess; `SplatTools.prepare/3` derives a better
    one at conversion time.
    """
  )

  attr(:height, :string, default: "480px", doc: "CSS height for the container")

  attr(:autorotate, :boolean,
    default: false,
    doc: "slowly orbit until the visitor interacts, then stop and stay stopped"
  )

  attr(:load, :string,
    default: "eager",
    values: ~w(eager click),
    doc:
      "\"eager\" fetches on mount; \"click\" shows a load button first — " <>
        "engine plus scan is easily ten megabytes of somebody's mobile data"
  )

  attr(:load_label, :string,
    default: "Load 3D scan",
    doc: "the click-to-load button's text; say the size here"
  )

  attr(:camera_mode, :string,
    default: "orbit",
    values: ~w(orbit look),
    doc:
      "\"orbit\" circles the camera around the target (inspecting an object); " <>
        "\"look\" is first-person — drag turns the camera in place, wheel walks " <>
        "(standing inside a scanned room)"
  )

  attr(:autorotate_speed, :integer,
    default: 12,
    doc:
      "orbit speed in degrees per second. The default suits an object on a " <>
        "turntable; an interior scan wants 3-5 or the orbit reads as a pan"
  )

  attr(:background, :string,
    default: "#111318",
    doc: "hex colour behind the splat — #rgb, #rgba, #rrggbb or #rrggbbaa"
  )

  attr(:dpr_cap, :float,
    default: 2.0,
    doc: """
    Ceiling on device pixel ratio. The reason mobile struggles with splats is
    overdraw and alpha blending on a tiled GPU, not arithmetic, so rendering a
    3× backing store costs nine times the fill rate for a screen nobody is
    holding to their eye. Capping is the single most effective mobile lever.
    """
  )

  attr(:pause_offscreen, :boolean,
    default: true,
    doc: "stop rendering while the element is scrolled out of view or the tab is hidden"
  )

  attr(:interactive, :boolean, default: true, doc: "allow orbit, pan and zoom")

  attr(:class, :string, default: nil, doc: "classes for the container element")

  attr(:engine_url, :string,
    default: nil,
    doc: """
    Where to load the rendering engine from, overriding
    `SplatViewer.engine_path/0` for this element.
    """
  )

  attr(:glslang_url, :string,
    default: nil,
    doc: """
    URL of PlayCanvas's `glslang` shader compiler. Supply this **and**
    `:twgsl_url` to enable the WebGPU backend; without both, WebGL2 is used.
    Asking for WebGPU without them makes the engine log an error on every
    mount before falling back, so it is off by default.
    """
  )

  attr(:twgsl_url, :string, default: nil, doc: "URL of PlayCanvas's `twgsl` shader compiler.")

  attr(:rest, :global)

  @spec splat_viewer(map()) :: Phoenix.LiveView.Rendered.t()
  def splat_viewer(assigns) do
    assigns =
      assigns
      |> assign(:id, assigns[:id] || generate_id(assigns.src))
      |> assign(:camera_json, encode_camera(assigns.camera))
      |> assign(:dpr_cap, validate_dpr_cap(assigns.dpr_cap))
      |> assign(:background, validate_background(assigns.background))
      |> assign(:height, validate_height(assigns.height))
      |> assign(:engine_url, assigns[:engine_url] || SplatViewer.engine_path())

    ~H"""
    <div
      id={@id}
      phx-hook="SplatViewer"
      phx-update="ignore"
      class={@class}
      style={"height: #{@height}; position: relative; overflow: hidden; background: #{@background};"}
      data-src={@src}
      data-camera={@camera_json}
      data-autorotate={to_string(@autorotate)}
      data-autorotate-speed={to_string(@autorotate_speed)}
      data-camera-mode={@camera_mode}
      data-load={@load}
      data-load-label={@load_label}
      data-background={@background}
      data-dpr-cap={to_string(@dpr_cap)}
      data-pause-offscreen={to_string(@pause_offscreen)}
      data-interactive={to_string(@interactive)}
      data-engine-url={@engine_url}
      data-glslang-url={@glslang_url}
      data-twgsl-url={@twgsl_url}
      {@rest}
    >
      <div data-splat-status role="status" aria-live="polite">
        Loading 3D scan&hellip;
      </div>
    </div>
    """
  end

  # phx-update="ignore" is what keeps the canvas alive across re-renders: without
  # it, any parent diff replaces the element's children and the WebGL context
  # goes with them. The hook owns everything inside this element.

  defp encode_camera(nil), do: nil

  defp encode_camera(camera) do
    case Camera.new(camera) do
      {:ok, camera} ->
        Camera.to_json(camera)

      {:error, reason} ->
        raise ArgumentError, "invalid :camera for <.splat_viewer /> — #{reason}"
    end
  end

  defp validate_dpr_cap(cap) when is_number(cap) and cap >= 1, do: cap * 1.0

  defp validate_dpr_cap(cap) do
    raise ArgumentError,
          ":dpr_cap must be a number of at least 1 — below 1 renders fewer pixels than the " <>
            "element occupies, which is blur rather than economy. Got #{inspect(cap)}"
  end

  # Hex only, and deliberately narrower than CSS.
  #
  # The renderer reads this colour with `parseInt` on the hex digits, so a
  # named colour comes out black and `rgb(...)` comes out transparent —
  # silently, in both cases. An earlier version accepted all three because
  # they are valid CSS, which made the element's background and the rendered
  # clear colour disagree without saying so.
  #
  # It also lands in a style attribute, so restricting it to hex removes any
  # question of injection through what looks like a harmless option.
  @colour ~r/^#([0-9a-fA-F]{3,4}|[0-9a-fA-F]{6}|[0-9a-fA-F]{8})$/

  defp validate_background(background) when is_binary(background) do
    if Regex.match?(@colour, background) do
      background
    else
      raise ArgumentError,
            ":background must be a hex colour — #rgb, #rgba, #rrggbb or #rrggbbaa. Named " <>
              "colours and rgb()/hsl() are not accepted, because the renderer reads this " <>
              "value as hex digits and would silently draw something else. " <>
              "Got #{inspect(background)}"
    end
  end

  defp validate_background(other) do
    raise ArgumentError, ":background must be a string, got #{inspect(other)}"
  end

  # `:height` lands in the same style attribute as `:background`, so guarding
  # only one of them left the other as the way in. HEEx escapes quotes, so
  # neither was an XSS — but a CSS injection through a sizing option is still
  # not worth leaving open.
  @length ~r/^(\d+(\.\d+)?(px|rem|em|vh|vw|%|ch)|auto)$/

  defp validate_height(height) when is_binary(height) do
    trimmed = String.trim(height)

    if Regex.match?(@length, trimmed) do
      trimmed
    else
      raise ArgumentError,
            ~s(:height must be a CSS length such as "480px", "60vh" or "auto". For anything ) <>
              ~s(more elaborate use :class with an aspect-ratio utility. Got #{inspect(height)})
    end
  end

  defp validate_height(other) do
    raise ArgumentError, ":height must be a string, got #{inspect(other)}"
  end

  # Derived from the src so that two viewers on a page get different ids
  # without the caller having to think about it, and so the id is stable across
  # renders — a changing id would remount the hook and rebuild the scene.
  defp generate_id(src) when is_binary(src) do
    "splat-" <>
      (:crypto.hash(:sha256, src) |> Base.url_encode64(padding: false) |> binary_part(0, 12))
  end

  defp generate_id(other) do
    raise ArgumentError, ":src must be a string, got #{inspect(other)}"
  end
end
