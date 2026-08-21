defmodule SplatViewerTest do
  use ExUnit.Case, async: true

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

    test "is configurable" do
      Application.put_env(:splat_viewer, :engine_path, "/vendor/pc.mjs")
      on_exit(fn -> Application.delete_env(:splat_viewer, :engine_path) end)

      assert SplatViewer.engine_path() == "/vendor/pc.mjs"
    end
  end
end
