defmodule SplatViewer.CameraTest do
  use ExUnit.Case, async: true

  alias SplatViewer.Camera

  doctest SplatViewer.Camera

  describe "new/1" do
    test "accepts atom keys and tuples" do
      assert {:ok, camera} = Camera.new(%{position: {1, 2, 3}, target: {0, 0, 0}})

      assert camera.position == {1, 2, 3}
      assert camera.fov == 50.0
    end

    # It arrives as JSON from a database column as often as it arrives as a
    # struct in the same VM, and there the keys are strings and the vectors are
    # lists.
    test "accepts string keys and lists" do
      assert {:ok, camera} = Camera.new(%{"position" => [1, 2, 3], "target" => [0, 0, 0]})

      assert camera.position == {1, 2, 3}
      assert camera.target == {0, 0, 0}
    end

    test "a struct passes through unchanged" do
      camera = Camera.new!(%{position: [1, 2, 3], target: [0, 0, 0]})

      assert Camera.new(camera) == {:ok, camera}
    end

    test "a given fov is kept" do
      assert {:ok, %{fov: 65}} = Camera.new(%{position: [1, 1, 1], target: [0, 0, 0], fov: 65})
    end

    test "an explicit nil fov falls back to the default" do
      assert {:ok, %{fov: 50.0}} =
               Camera.new(%{position: [1, 1, 1], target: [0, 0, 0], fov: nil})
    end
  end

  describe "rejecting what cannot be rendered" do
    test "a missing vector names which one" do
      assert {:error, message} = Camera.new(%{position: [1, 2, 3]})
      assert message =~ "target"

      assert {:error, message} = Camera.new(%{target: [1, 2, 3]})
      assert message =~ "position"
    end

    test "a vector of the wrong shape is refused" do
      for bad <- [[1, 2], [1, 2, 3, 4], "1,2,3", {1, 2}, [1, "2", 3], nil] do
        assert {:error, _} = Camera.new(%{position: bad, target: [0, 0, 0]}),
               "position #{inspect(bad)} was accepted"
      end
    end

    # Zero has no geometry to divide by and 180 turns the scene inside out;
    # the renderer would do one of those rather than say so.
    test "a degenerate field of view is refused" do
      for bad <- [0, -10, 180, 200, "50"] do
        assert {:error, message} = Camera.new(%{position: [1, 1, 1], target: [0, 0, 0], fov: bad})
        assert message =~ "fov"
      end
    end

    # The viewer divides by the distance between them; zero gives a NaN that
    # the clamps pass straight through, and one drag then puts the camera
    # permanently nowhere.
    test "a camera standing on its own target is refused" do
      assert {:error, message} = Camera.new(%{position: [0, 0, 0], target: [0, 0, 0]})
      assert message =~ "must differ"

      assert {:error, _} = Camera.new(%{position: [1.5, 2, 3], target: [1.5, 2, 3]})
      assert {:ok, _} = Camera.new(%{position: [0, 0, 1], target: [0, 0, 0]})
    end

    test "a non-map is refused" do
      assert {:error, _} = Camera.new("nope")
      assert {:error, _} = Camera.new(nil)
    end

    # String.to_existing_atom would raise on a key no atom exists for, which
    # would turn a malformed input into a crash rather than an error.
    test "an unrelated map is an error, not an exception" do
      assert {:error, _} = Camera.new(%{"nonexistent_key_abcxyz" => 1})
    end

    test "new!/1 raises with the same message" do
      assert_raise ArgumentError, ~r/needs a target/, fn ->
        Camera.new!(%{position: [1, 2, 3]})
      end
    end
  end

  describe "to_json/1" do
    test "produces the shape the hook reads" do
      camera = Camera.new!(%{position: [2.5, 1.0, -2.5], target: [0, 1, 0], fov: 60})

      assert Jason.decode!(Camera.to_json(camera)) == %{
               "position" => [2.5, 1.0, -2.5],
               "target" => [0, 1, 0],
               "fov" => 60
             }
    end

    test "round-trips through JSON" do
      camera = Camera.new!(%{position: [1, 2, 3], target: [4, 5, 6], fov: 42})

      assert {:ok, decoded} = camera |> Camera.to_json() |> Jason.decode!() |> Camera.new()
      assert decoded == camera
    end
  end
end
