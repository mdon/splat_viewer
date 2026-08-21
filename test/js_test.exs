defmodule SplatViewer.JsTest do
  @moduledoc """
  Runs the hook's own test suite as part of `mix test`.

  The JavaScript is half of this package and the half where the interesting
  failures live — a leaked renderer, a canvas that stays black after a
  backgrounded tab. Leaving its tests to a separate command means they are run
  when someone remembers to, which is not often enough for the thing that
  breaks slowly.

  Skipped when Node is not installed, so a checkout without it still runs
  green.
  """

  use ExUnit.Case, async: true

  @suite Path.expand("js/hook_test.mjs", __DIR__)

  @tag :js
  test "the browser hook's lifecycle suite passes" do
    if System.find_executable("node") do
      {output, status} = System.cmd("node", [@suite], stderr_to_stdout: true)

      assert status == 0, "the hook's own test suite failed:\n\n#{output}"
      assert output =~ ~r/\d+ tests, 0 failures/
    else
      IO.puts("\n  js_test: skipping — node is not installed\n")
    end
  end

  test "the hook parses as an ES module" do
    if System.find_executable("node") do
      script = """
      const fs = require('fs');
      const vm = require('vm');
      new vm.SourceTextModule(fs.readFileSync(process.argv[1], 'utf8'));
      """

      {output, status} =
        System.cmd("node", ["--experimental-vm-modules", "-e", script, SplatViewer.hook_path()],
          stderr_to_stdout: true
        )

      assert status == 0, output
    end
  end
end
