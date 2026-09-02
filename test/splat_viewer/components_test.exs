defmodule SplatViewer.ComponentsTest do
  use ExUnit.Case, async: true

  import Phoenix.LiveViewTest, only: [render_component: 2]
  import SplatViewer.Components

  alias SplatViewer.Camera

  defp markup(assigns) do
    render_component(&splat_viewer/1, assigns)
  end

  defp attr(html, selector, name) do
    html |> Floki.parse_fragment!() |> Floki.attribute(selector, name) |> List.first()
  end

  describe "the rendered element" do
    test "carries the hook and the source" do
      html = markup(%{src: "/scans/room.sog"})

      assert attr(html, "div", "phx-hook") == "SplatViewer"
      assert attr(html, "div", "data-src") == "/scans/room.sog"
    end

    # Without phx-update="ignore" any parent re-render replaces this element's
    # children, and the canvas — with its WebGL context and every buffer the
    # splat uploaded — goes with them.
    test "tells LiveView not to touch its children" do
      assert markup(%{src: "/a.sog"}) |> attr("div", "phx-update") == "ignore"
    end

    test "an explicit id is used as given" do
      assert markup(%{src: "/a.sog", id: "my-viewer"}) |> attr("div", "id") == "my-viewer"
    end

    # A changing id remounts the hook and rebuilds the whole scene, so the
    # generated one has to be a pure function of the source.
    test "a generated id is stable across renders" do
      first = markup(%{src: "/scans/room.sog"}) |> attr("div", "id")
      second = markup(%{src: "/scans/room.sog"}) |> attr("div", "id")

      assert first == second
      assert String.starts_with?(first, "splat-")
    end

    test "two sources on a page get different ids" do
      one = markup(%{src: "/a.sog"}) |> attr("div", "id")
      two = markup(%{src: "/b.sog"}) |> attr("div", "id")

      refute one == two
    end

    test "a status element is rendered for screen readers and for failures" do
      html = markup(%{src: "/a.sog"})

      assert html =~ ~s(role="status")
      assert html =~ ~s(aria-live="polite")
      assert html =~ "data-splat-status"
    end
  end

  describe "options crossing into the browser" do
    test "defaults are all present, so the hook never has to guess" do
      html = markup(%{src: "/a.sog"})

      assert attr(html, "div", "data-autorotate") == "false"
      assert attr(html, "div", "data-pause-offscreen") == "true"
      assert attr(html, "div", "data-interactive") == "true"
      assert attr(html, "div", "data-dpr-cap") == "2.0"
      assert attr(html, "div", "data-background") == "#111318"
    end

    test "booleans render as strings the hook can compare" do
      html = markup(%{src: "/a.sog", autorotate: true, pause_offscreen: false})

      assert attr(html, "div", "data-autorotate") == "true"
      assert attr(html, "div", "data-pause-offscreen") == "false"
    end

    test "the height reaches the style attribute" do
      assert markup(%{src: "/a.sog", height: "600px"}) |> attr("div", "style") =~ "height: 600px"
    end

    test "classes are passed through" do
      assert markup(%{src: "/a.sog", class: "rounded-lg"}) |> attr("div", "class") == "rounded-lg"
    end

    test "global attributes are passed through" do
      html = markup(%{src: "/a.sog", "aria-label": "A scan of the kitchen"})

      assert attr(html, "div", "aria-label") == "A scan of the kitchen"
    end
  end

  describe "the camera" do
    test "is absent when not given" do
      # "data-camera=" with the equals sign — data-camera-mode always renders
      # and would otherwise substring-match.
      refute markup(%{src: "/a.sog"}) =~ "data-camera="
    end

    test "a struct is serialised as JSON" do
      camera = Camera.new!(%{position: [2, 1, -2], target: [0, 0, 0], fov: 60})

      json = markup(%{src: "/a.sog", camera: camera}) |> attr("div", "data-camera")

      assert Jason.decode!(json) == %{
               "position" => [2, 1, -2],
               "target" => [0, 0, 0],
               "fov" => 60
             }
    end

    # It arrives as a struct in the same VM, and as JSON with string keys out
    # of a database column. Both are the normal case.
    test "a plain map with string keys works too" do
      camera = %{"position" => [1, 2, 3], "target" => [0, 0, 0]}

      json = markup(%{src: "/a.sog", camera: camera}) |> attr("div", "data-camera")

      assert Jason.decode!(json)["position"] == [1, 2, 3]
      assert Jason.decode!(json)["fov"] == 50.0
    end

    # A bad camera caught in JavaScript is a console warning nobody sees, on a
    # page showing an empty grey box. Caught here it names the mistake.
    test "an invalid camera raises with a message naming the problem" do
      assert_raise ArgumentError, ~r/position must be three numbers/, fn ->
        markup(%{src: "/a.sog", camera: %{position: "over there", target: [0, 0, 0]}})
      end

      assert_raise ArgumentError, ~r/needs a target/, fn ->
        markup(%{src: "/a.sog", camera: %{position: [1, 2, 3]}})
      end

      assert_raise ArgumentError, ~r/fov must be a number/, fn ->
        markup(%{src: "/a.sog", camera: %{position: [1, 2, 3], target: [0, 0, 0], fov: 0}})
      end
    end
  end

  describe "validation" do
    # The renderer reads this value as hex digits, so a named colour comes out
    # black and rgb() comes out transparent — silently. Accepting them because
    # they are valid CSS made the element's background and the rendered clear
    # colour disagree with nothing said about it.
    test "colours the renderer cannot read are refused, even though CSS accepts them" do
      for bad <- ["black", "red", "rgb(10, 20, 30)", "rgba(0,0,0,0.5)", "hsl(0 0% 0%)", "inherit"] do
        assert_raise ArgumentError, ~r/must be a hex colour/, fn ->
          markup(%{src: "/a.sog", background: bad})
        end
      end
    end

    # It also lands in a style attribute, so restricting it to hex removes any
    # question of injection through what looks like a harmless option.
    test "a background that is not a colour at all is refused" do
      for bad <- [
            "#fff; background-image: url(https://evil.example/x)",
            "\" onload=\"alert(1)",
            "url(javascript:alert(1))",
            "}</style><script>alert(1)</script>",
            "#gggggg"
          ] do
        assert_raise ArgumentError, ~r/must be a hex colour/, fn ->
          markup(%{src: "/a.sog", background: bad})
        end
      end
    end

    test "hex colours in every accepted length work" do
      for good <- ["#fff", "#fffa", "#111318", "#11131840"] do
        assert markup(%{src: "/a.sog", background: good}) =~ good
      end
    end

    # :height lands in the same style attribute, so guarding only :background
    # left the other one as the way in.
    test "a height that is not a length is refused" do
      for bad <- [
            "500px; background-image: url(https://evil.example/x)",
            "expression(alert(1))",
            "calc(100% - 10px)",
            ""
          ] do
        assert_raise ArgumentError, ~r/must be a CSS length/, fn ->
          markup(%{src: "/a.sog", height: bad})
        end
      end
    end

    test "ordinary lengths work" do
      for good <- ["480px", "60vh", "100%", "30rem", "auto"] do
        assert markup(%{src: "/a.sog", height: good}) |> attr("div", "style") =~ good
      end
    end

    # Below 1 the backing store is smaller than the element, which is blur
    # rather than economy — and a plausible typo for someone reaching for a cap.
    test "a dpr cap below 1 is refused" do
      assert_raise ArgumentError, ~r/at least 1/, fn ->
        markup(%{src: "/a.sog", dpr_cap: 0.5})
      end
    end

    test "a non-string src is refused" do
      assert_raise ArgumentError, ~r/:src must be a string/, fn ->
        markup(%{src: 42})
      end
    end
  end
end
