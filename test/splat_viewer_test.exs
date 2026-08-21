defmodule SplatViewerTest do
  use ExUnit.Case, async: true

  import Phoenix.LiveViewTest, only: [render_component: 2]

  describe "hook_path/0" do
    test "points at a file that exists in the package" do
      path = SplatViewer.hook_path()

      assert File.exists?(path), "the hook JavaScript is missing from priv/static"
      assert Path.extname(path) == ".js"
    end

    # The package ships `priv`, and forgetting it would mean the hook is
    # missing from the published tarball but present in a local checkout —
    # working for the author and broken for everyone else.
    test "priv is in the published file list" do
      files = Mix.Project.config()[:package][:files]

      assert "priv" in files
    end

    test "the shipped hook is a module exporting a default" do
      source = File.read!(SplatViewer.hook_path())

      assert source =~ "export default SplatViewer"
    end
  end

  describe "engine_path/0" do
    test "defaults to a path under /assets" do
      assert SplatViewer.engine_path() == "/assets/playcanvas.mjs"
    end

    # Asserting that the getter echoes the config was true while nothing read
    # the getter — the config was documented in two places and wired to
    # nothing, so only the JS global ever worked.
    test "the configured path actually reaches the rendered element" do
      Application.put_env(:splat_viewer, :engine_path, "/vendor/pc.mjs")
      on_exit(fn -> Application.delete_env(:splat_viewer, :engine_path) end)

      html =
        render_component(&SplatViewer.Components.splat_viewer/1,
          src: "/a.sog"
        )

      assert html =~ ~s(data-engine-url="/vendor/pc.mjs")
    end

    test "the default reaches the element too" do
      html =
        render_component(&SplatViewer.Components.splat_viewer/1,
          src: "/a.sog"
        )

      assert html =~ ~s(data-engine-url="/assets/playcanvas.mjs")
    end

    test "a per-element override wins over the config" do
      Application.put_env(:splat_viewer, :engine_path, "/vendor/pc.mjs")
      on_exit(fn -> Application.delete_env(:splat_viewer, :engine_path) end)

      html =
        render_component(&SplatViewer.Components.splat_viewer/1,
          src: "/a.sog",
          engine_url: "/special/pc.mjs"
        )

      assert html =~ ~s(data-engine-url="/special/pc.mjs")
    end
  end
end
