defmodule SplatViewerTest do
  use ExUnit.Case, async: true

  import Phoenix.LiveViewTest, only: [render_component: 2]

  describe "hook_path/0" do
    test "points at a file that exists in the package" do
      path = SplatViewer.hook_path()

      assert File.exists?(path), "the hook JavaScript is missing from priv/static"
      assert Path.extname(path) == ".js"
    end

    # Built and opened, not merely declared.
    #
    # The obvious version of this test asserts `"priv" in
    # Mix.Project.config()[:package][:files]` — which passes if the path
    # inside priv is wrong, if the file has been deleted, or if Hex ignores
    # the entry. It checks that someone wrote a string in a list.
    #
    # The failure it is guarding against is silent and only happens to other
    # people: the package installs, the component renders, the hook is never
    # found, and the viewer is an empty box. It works perfectly in a local
    # checkout, because there `lib` and `priv` are both just on disk.
    @tag :packaging
    test "the built package actually contains the hook" do
      files = build_package_contents()

      assert "priv/static/splat_viewer.js" in files,
             "the hook is missing from the tarball; shipped: #{inspect(files)}"

      # The npm side resolves the same file through package.json's `main` and
      # `exports`, so shipping one without the other is half a package.
      assert "package.json" in files
    end

    @tag :packaging
    test "the shipped hook is the real one, not an empty placeholder" do
      source = extract_from_package("priv/static/splat_viewer.js")

      assert byte_size(source) > 5_000
      assert source =~ "export default SplatViewer"
      assert source =~ "destroyed()"
    end

    test "the shipped hook is a module exporting a default" do
      source = File.read!(SplatViewer.hook_path())

      assert source =~ "export default SplatViewer"
    end
  end

  # Builds the package the way `mix hex.publish` would and returns the paths
  # inside it. A Hex tarball is a tar holding `contents.tar.gz`, which holds
  # the files themselves.
  defp build_package_contents do
    {files, _} = package_contents()
    files
  end

  defp extract_from_package(path) do
    {_files, contents} = package_contents()
    Map.fetch!(contents, path)
  end

  defp package_contents do
    root = Path.expand("..", __DIR__)
    tarball = Path.join(root, "splat_viewer-#{Mix.Project.config()[:version]}.tar")

    {_, 0} = System.cmd("mix", ["hex.build"], cd: root, stderr_to_stdout: true)

    try do
      {:ok, outer} = :erl_tar.extract(String.to_charlist(tarball), [:memory])
      {~c"contents.tar.gz", gzipped} = List.keyfind(outer, ~c"contents.tar.gz", 0)

      {:ok, inner} = :erl_tar.extract({:binary, gzipped}, [:memory, :compressed])

      contents = Map.new(inner, fn {name, data} -> {List.to_string(name), data} end)
      {Map.keys(contents), contents}
    after
      File.rm(tarball)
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
